/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from './DaemonClient.js';
import type { DaemonWorkspacePrSelectorOptions } from './workspace-pr-decision.js';
import {
  isDaemonGitHubPrFileDiffResponse,
  type DaemonGitHubPrFileDiffResponse,
} from './workspace-pr-file-diff-types.js';

const WORKSPACE_PR_FILE_DIFF_READ_TIMEOUT_MS = 200_000;

export interface DaemonWorkspacePrFileDiffOptions
  extends DaemonWorkspacePrSelectorOptions {
  headSha?: string;
  refresh?: boolean;
}

function buildFileDiffQuery(
  filePath: string,
  options?: DaemonWorkspacePrFileDiffOptions,
): string {
  const params = new URLSearchParams();
  params.set('path', filePath);
  if (options?.headSha != null && options.headSha !== '') {
    params.set('headSha', options.headSha);
  }
  if (options?.refresh) params.set('refresh', '1');
  if (options?.cwd != null && options.cwd !== '') {
    params.set('cwd', options.cwd);
  }
  if (options?.sessionId != null && options.sessionId !== '') {
    params.set('sessionId', options.sessionId);
  }
  if (options?.repo != null && options.repo !== '') {
    params.set('repo', options.repo);
  }
  return `?${params.toString()}`;
}

export async function fetchWorkspaceGitHubPrFileDiff(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  filePath: string,
  options?: DaemonWorkspacePrFileDiffOptions,
): Promise<DaemonGitHubPrFileDiffResponse> {
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error('PR number must be a positive integer');
  }
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new Error('File path must be a non-empty string');
  }
  const body = await client.workspaceJsonRequest<unknown>(
    encodeURIComponent(workspaceSelector),
    `/github/prs/${prNumber}/files/diff${buildFileDiffQuery(filePath, options)}`,
    'GET /workspaces/:workspace/github/prs/:number/files/diff',
    {
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_FILE_DIFF_READ_TIMEOUT_MS,
      ...(options?.signal ? { signal: options.signal } : {}),
    },
  );
  if (
    !isDaemonGitHubPrFileDiffResponse(body) ||
    body.prNumber !== prNumber ||
    body.file.path !== filePath
  ) {
    throw new Error('Daemon returned an invalid PR file diff response');
  }
  return body;
}
