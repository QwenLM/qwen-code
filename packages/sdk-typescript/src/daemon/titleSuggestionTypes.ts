/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonSessionTitleSuggestionReason =
  | 'empty_history'
  | 'no_model'
  | 'no_client'
  | 'empty_result'
  | 'aborted'
  | 'rate_limited'
  | 'auth_error'
  | 'network_error'
  | 'timeout'
  | 'invalid_response'
  | 'model_error'
  | 'transcript_too_large';

export interface DaemonSessionTitleSuggestionResult {
  sessionId: string;
  title: string | null;
  reason?: DaemonSessionTitleSuggestionReason;
}

export interface DaemonSessionTitleSuggestionOptions {
  signal?: AbortSignal;
  clientId?: string;
}

export type DaemonSessionTitleHistorySource = 'manual' | 'auto' | 'prompt';

export interface DaemonSessionTitleHistoryEntry {
  displayName: string;
  source: DaemonSessionTitleHistorySource;
  updatedAt: string;
}

export interface DaemonSessionTitleHistoryResult {
  sessionId: string;
  current: DaemonSessionTitleHistoryEntry | null;
  /** Displaced titles ordered newest-first (most recently replaced first). */
  history: DaemonSessionTitleHistoryEntry[];
}

export interface DaemonSessionTitleHistoryOptions {
  archived?: boolean;
  signal?: AbortSignal;
}

export function sessionTitleHistoryRequest(
  scope: 'primary' | 'standalone' | 'workspace',
  sessionId: string,
  opts?: DaemonSessionTitleHistoryOptions,
): [string, string, { mode: 'rest'; signal?: AbortSignal }] {
  const qs =
    opts?.archived === true
      ? '?archived=true'
      : opts?.archived === false
        ? '?archived=false'
        : '';
  const base = scope === 'standalone' ? '/standalone/sessions' : '/session';
  const route =
    scope === 'standalone'
      ? 'GET /standalone/sessions/:id/title/history'
      : scope === 'workspace'
        ? 'GET /workspaces/:workspace/session/:id/title/history'
        : 'GET /session/:id/title/history';
  return [
    `${base}/${encodeURIComponent(sessionId)}/title/history${qs}`,
    route,
    { mode: 'rest', signal: opts?.signal },
  ];
}
