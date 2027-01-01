/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from './DaemonClient.js';

export interface DaemonWorkspacePrFileViewedRequest {
  path: string;
  viewed: boolean;
  repo?: string;
  expectedPrNodeId?: string;
}

export interface DaemonWorkspacePrFileViewedResult {
  v: 1;
  workspaceCwd: string;
  prNumber: number;
  prNodeId: string;
  path: string;
  viewed: boolean;
  viewedState: 'VIEWED' | 'UNVIEWED';
}

export interface DaemonWorkspacePrFileViewedOptions {
  repo?: string;
  signal?: AbortSignal;
}

const PR_FILE_VIEWED_MUTATION_TIMEOUT_MS = 90_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertPrNumber(prNumber: number): void {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error('PR number must be a positive integer.');
  }
}

export function isDaemonWorkspacePrFileViewedResult(
  value: unknown,
): value is DaemonWorkspacePrFileViewedResult {
  if (!isRecord(value)) return false;
  if (value['v'] !== 1) return false;
  if (
    typeof value['workspaceCwd'] !== 'string' ||
    value['workspaceCwd'].length === 0
  ) {
    return false;
  }
  if (
    typeof value['prNumber'] !== 'number' ||
    !Number.isSafeInteger(value['prNumber']) ||
    value['prNumber'] <= 0
  ) {
    return false;
  }
  if (typeof value['prNodeId'] !== 'string' || value['prNodeId'].length === 0) {
    return false;
  }
  if (typeof value['path'] !== 'string' || value['path'].length === 0) {
    return false;
  }
  if (typeof value['viewed'] !== 'boolean') return false;
  const expectedState = value['viewed'] ? 'VIEWED' : 'UNVIEWED';
  return value['viewedState'] === expectedState;
}

export function resolveWorkspacePrFileViewedRepo(
  request: DaemonWorkspacePrFileViewedRequest,
  options?: DaemonWorkspacePrFileViewedOptions,
): string | undefined {
  const reqRepo =
    request.repo !== undefined && request.repo !== ''
      ? request.repo
      : undefined;
  const optRepo =
    options?.repo !== undefined && options.repo !== ''
      ? options.repo
      : undefined;
  if (reqRepo !== undefined && optRepo !== undefined && reqRepo !== optRepo) {
    throw new Error('`repo` in request conflicts with options.repo.');
  }
  return reqRepo ?? optRepo;
}

export async function requestWorkspaceGitHubPrFileViewed(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  encodedWorkspaceSelector: string,
  prNumber: number,
  request: DaemonWorkspacePrFileViewedRequest,
  options?: DaemonWorkspacePrFileViewedOptions,
): Promise<DaemonWorkspacePrFileViewedResult> {
  assertPrNumber(prNumber);
  if (typeof request.path !== 'string' || request.path.trim().length === 0) {
    throw new Error('PR file path must be a non-empty string.');
  }
  if (typeof request.viewed !== 'boolean') {
    throw new Error('PR file viewed flag must be a boolean.');
  }
  if (
    request.expectedPrNodeId !== undefined &&
    (typeof request.expectedPrNodeId !== 'string' ||
      request.expectedPrNodeId.trim().length === 0)
  ) {
    throw new Error('`expectedPrNodeId` must be a non-empty string.');
  }
  const expectedPrNodeId = request.expectedPrNodeId?.trim();
  const repo = resolveWorkspacePrFileViewedRepo(request, options);

  const result = await client.workspaceJsonRequest<unknown>(
    encodedWorkspaceSelector,
    `/github/prs/${prNumber}/files/viewed`,
    'POST /workspaces/:workspace/github/prs/:number/files/viewed',
    {
      method: 'POST',
      body: {
        path: request.path,
        viewed: request.viewed,
        ...(repo !== undefined ? { repo } : {}),
        ...(expectedPrNodeId !== undefined ? { expectedPrNodeId } : {}),
      },
      mode: 'rest',
      timeoutMs: PR_FILE_VIEWED_MUTATION_TIMEOUT_MS,
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    },
  );
  if (
    !isDaemonWorkspacePrFileViewedResult(result) ||
    result.prNumber !== prNumber ||
    result.path !== request.path ||
    result.viewed !== request.viewed
  ) {
    throw new Error(
      'Daemon returned an invalid PR file viewed-state response.',
    );
  }
  return result;
}

/**
 * Mark or unmark a file as viewed on GitHub via
 * `POST /workspaces/:workspace/github/prs/:number/files/viewed`.
 */
export function setWorkspaceGitHubPrFileViewed(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspace: string,
  prNumber: number,
  request: DaemonWorkspacePrFileViewedRequest,
  options?: DaemonWorkspacePrFileViewedOptions,
): Promise<DaemonWorkspacePrFileViewedResult> {
  return requestWorkspaceGitHubPrFileViewed(
    client,
    encodeURIComponent(workspace),
    prNumber,
    request,
    options,
  );
}
