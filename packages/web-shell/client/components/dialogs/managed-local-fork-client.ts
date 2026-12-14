/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getDaemonAuthHeaders } from '../../config/daemon';

export type ManagedForkDeliveryMode = 'draft' | 'submit';

export type ManagedTargetWorkspaceMatchReason =
  | 'exact_path'
  | 'display_name'
  | 'default'
  | 'none';

export interface ManagedForkWorkspaceOption {
  workspaceId: string;
  displayName: string;
  state: string;
  canCreateSession: boolean;
  defaultCwdRelative: string;
  canSelectDirectory: boolean;
}

export interface ManagedForkPreviewStats {
  sourceFileBytes: number;
  scannedBytes: number;
  sourceWindowed: boolean;
  totalMessages: number;
  includedMessages: number;
  omittedMessages: number;
  omittedToolResults: number;
  omittedBinaryParts: number;
  skippedOversizedLines: number;
  skippedMalformedLines: number;
  redactedCount: number;
  truncated: boolean;
  handoffBytes: number;
  handoffSerializedBytes: number;
  maxBytes: number;
  maxAllowedBytes: number;
}

export interface ManagedForkPreviewResponse {
  source: {
    sessionId: string;
    workspaceId: string;
    workspaceCwd: string;
    workspaceName: string;
    archiveState: 'active' | 'archived';
    gitBranch?: string;
    readOnly: true;
  };
  suggestedTitle: string;
  handoffPrompt: string;
  stats: ManagedForkPreviewStats;
  target: {
    matchedWorkspaceId: string | null;
    recommendedWorkspaceId: string | null;
    matchReason: ManagedTargetWorkspaceMatchReason;
    defaultWorkspaceId: string | null;
    workspaces: ManagedForkWorkspaceOption[];
  };
}

export interface ManagedForkSubmitRequest {
  sourceSessionId: string;
  sourceWorkspace: string;
  sourceArchiveState?: 'active' | 'archived';
  targetWorkspaceId: string;
  targetCwdRelative?: string;
  title: string;
  handoffPrompt: string;
  deliveryMode: ManagedForkDeliveryMode;
  idempotencyKey: string;
}

export interface ManagedForkSubmitResponse {
  sessionId: string;
  workspaceId: string;
  cwdRelative: string;
  title: string;
  deliveryMode: ManagedForkDeliveryMode;
  handoffPrompt: string;
  handoffBytes: number;
  handoffSerializedBytes: number;
  replayed: boolean;
  turnId?: string;
  operationId?: string;
  status?: string;
  sourceSessionId: string;
  sourceArchiveState: 'active' | 'archived';
  sourceReadOnly: true;
}

export class ManagedLocalForkRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ManagedLocalForkRequestError';
    this.status = status;
    this.code = code;
  }
}

export interface ManagedLocalForkClient {
  preview(
    request: {
      sourceSessionId: string;
      sourceWorkspace: string;
      sourceArchiveState?: 'active' | 'archived';
      maxBytes?: number;
    },
    signal?: AbortSignal,
  ): Promise<ManagedForkPreviewResponse>;
  forkToManaged(
    request: ManagedForkSubmitRequest,
    signal?: AbortSignal,
  ): Promise<ManagedForkSubmitResponse>;
}

function normalizeBaseUrl(baseUrl?: string): string {
  const raw = baseUrl?.trim();
  if (!raw) {
    return typeof window !== 'undefined' ? window.location.origin : '';
  }
  return raw.replace(/\/+$/, '');
}

async function postForkJson<T>(
  url: string,
  body: unknown,
  extraHeaders?: Record<string, string>,
  signal?: AbortSignal,
): Promise<T> {
  const authHeaders = getDaemonAuthHeaders();
  const headers = new Headers(authHeaders);
  headers.set('Content-Type', 'application/json');
  headers.set('Accept', 'application/json');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    cache: 'no-store',
    credentials: 'same-origin',
    signal,
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    const obj =
      parsed && typeof parsed === 'object'
        ? (parsed as Record<string, unknown>)
        : {};
    const code =
      typeof obj['error'] === 'string'
        ? obj['error']
        : typeof obj['code'] === 'string'
          ? obj['code']
          : `http_${response.status}`;
    const message =
      typeof obj['message'] === 'string' && obj['message'].trim().length > 0
        ? obj['message'].trim()
        : `Request failed with status ${response.status}.`;
    throw new ManagedLocalForkRequestError(response.status, code, message);
  }
  return parsed as T;
}

export function createManagedLocalForkClient(
  baseUrl?: string,
): ManagedLocalForkClient {
  const origin = normalizeBaseUrl(baseUrl);
  return {
    preview(request, signal) {
      return postForkJson<ManagedForkPreviewResponse>(
        `${origin}/managed/local/fork-preview`,
        request,
        undefined,
        signal,
      );
    },
    forkToManaged(request, signal) {
      return postForkJson<ManagedForkSubmitResponse>(
        `${origin}/managed/local/fork-to-managed`,
        request,
        { 'Idempotency-Key': request.idempotencyKey },
        signal,
      );
    },
  };
}

export function createForkIdempotencyKey(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return `fork-${crypto.randomUUID()}`;
  }
  return `fork-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}
