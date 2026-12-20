/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface PersonalWorkerNodeView {
  nodeId: string;
  displayName: string;
  state: 'ACTIVE' | 'REVOKED' | string;
  onlineState: 'ONLINE' | 'OFFLINE' | string;
  protocolVersion: number;
  clientVersion: string;
  platform: string;
  agentBootId?: string;
  hostBootId?: string;
  capabilities: string[];
  allowedRoots: string[];
  connectedAt: number;
  lastHeartbeatAt: number;
  revokedAt: number;
  createdAt: number;
}

export interface PersonalWorkerPairingView {
  pairingId: string;
  displayName: string;
  platform: string;
  clientVersion: string;
  state: string;
  expiresAt: number;
}

export interface PersonalWorkerEnrollmentTokenView {
  pairingId: string;
  enrollmentToken: string;
  displayName: string;
  expiresAt: number;
}

export interface PersonalWorkerDirectoryProbeView {
  exists: boolean;
  isDirectory: boolean;
  allowed: boolean;
  canonicalPath?: string;
  reason?: string;
}

export interface PersonalWorkerRegisteredWorkspaceView {
  workspaceId: string;
  storageId: string;
  nodeId: string;
  canonicalRoot: string;
  displayName: string;
  created: boolean;
}

export interface PersonalWorkerReattachView {
  sessionId: string;
  workspaceId: string;
  nodeId: string;
  recovered: boolean;
  state: string;
  releasedBindings: number;
}

export interface PersonalWorkerClient {
  listNodes(
    includeRevoked?: boolean,
    signal?: AbortSignal,
  ): Promise<{ nodes: PersonalWorkerNodeView[] }>;
  approvePairing(
    userCode: string,
    displayName?: string,
    signal?: AbortSignal,
  ): Promise<PersonalWorkerPairingView>;
  denyPairing(
    userCode: string,
    signal?: AbortSignal,
  ): Promise<{ status: string }>;
  createEnrollmentToken(
    displayName?: string,
    signal?: AbortSignal,
  ): Promise<PersonalWorkerEnrollmentTokenView>;
  renameNode(
    nodeId: string,
    displayName: string,
    signal?: AbortSignal,
  ): Promise<PersonalWorkerNodeView>;
  revokeNode(
    nodeId: string,
    signal?: AbortSignal,
  ): Promise<PersonalWorkerNodeView>;
  checkDirectory(
    nodeId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<PersonalWorkerDirectoryProbeView>;
  registerWorkspace(
    request: {
      nodeId: string;
      path: string;
      displayName?: string;
      idempotencyKey?: string;
    },
    signal?: AbortSignal,
  ): Promise<PersonalWorkerRegisteredWorkspaceView>;
  confirmSessionReattach?(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<PersonalWorkerReattachView>;
}

export interface PersonalWorkerHttpClientOptions {
  /** Base Web Shell API URL ending at `/api/agent/web-shell/v1` (no trailing slash). */
  apiBaseUrl: string;
  fetchImpl?: typeof fetch;
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
}

export function createPersonalWorkerClient(
  options: PersonalWorkerHttpClientOptions,
): PersonalWorkerClient {
  const base = options.apiBaseUrl.replace(/\/+$/, '');
  const fetchFn = options.fetchImpl ?? fetch;

  async function postPath<T>(
    fullSuffix: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const resolvedHeaders = options.headers ? await options.headers() : {};
    const response = await fetchFn(`${base}${fullSuffix}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...resolvedHeaders,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
      signal,
    });
    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    }
    if (!response.ok) {
      const errObj =
        parsed['error'] && typeof parsed['error'] === 'object'
          ? (parsed['error'] as Record<string, unknown>)
          : parsed;
      const message =
        typeof errObj['message'] === 'string'
          ? errObj['message']
          : `Personal worker request failed (${response.status})`;
      throw new Error(message);
    }
    return parsed as T;
  }

  function post<T>(
    suffix: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    return postPath(`/personal-workers${suffix}`, body, signal, extraHeaders);
  }

  return {
    listNodes(includeRevoked = false, signal) {
      return post('/list', { includeRevoked }, signal);
    },
    approvePairing(userCode, displayName, signal) {
      return post(
        '/pairings/approve',
        { userCode, ...(displayName ? { displayName } : {}) },
        signal,
      );
    },
    denyPairing(userCode, signal) {
      return post('/pairings/deny', { userCode }, signal);
    },
    createEnrollmentToken(displayName, signal) {
      return post(
        '/enrollment-tokens/create',
        displayName ? { displayName } : {},
        signal,
      );
    },
    renameNode(nodeId, displayName, signal) {
      return post('/update', { nodeId, displayName }, signal);
    },
    revokeNode(nodeId, signal) {
      return post('/revoke', { nodeId }, signal);
    },
    checkDirectory(nodeId, path, signal) {
      return post('/check-directory', { nodeId, path }, signal);
    },
    registerWorkspace(request, signal) {
      return post(
        '/workspaces/register',
        {
          nodeId: request.nodeId,
          path: request.path,
          ...(request.displayName ? { displayName: request.displayName } : {}),
        },
        signal,
        request.idempotencyKey
          ? { 'Idempotency-Key': request.idempotencyKey }
          : undefined,
      );
    },
    confirmSessionReattach(sessionId, signal) {
      return postPath(
        '/sessions/recovery/confirm-personal-worker-reattach',
        { sessionId },
        signal,
      );
    },
  };
}
