/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from './DaemonClient.js';
import type { DaemonWorkspacePrSelectorOptions } from './workspace-pr-decision.js';
import {
  isDaemonGitHubPrReviewGuideResponse,
  type DaemonGitHubPrReviewGuideResponse,
} from './workspace-pr-review-guide-types.js';

const WORKSPACE_PR_REVIEW_GUIDE_READ_TIMEOUT_MS = 30_000;
const WORKSPACE_PR_REVIEW_GUIDE_GENERATE_TIMEOUT_MS = 120_000;

export interface DaemonWorkspacePrReviewGuideFetchOptions
  extends DaemonWorkspacePrSelectorOptions {
  /** Optional known head SHA so the daemon can check disk cache without a GitHub call. */
  headSha?: string;
}

export interface DaemonWorkspacePrReviewGuideGenerateOptions
  extends DaemonWorkspacePrSelectorOptions {
  /** Force regeneration even if a cached guide already exists for the current head SHA. */
  force?: boolean;
}

function assertPositivePrNumber(prNumber: number): void {
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error('PR number must be a positive integer');
  }
}

function buildReviewGuideQuery(
  options?: DaemonWorkspacePrReviewGuideFetchOptions,
): string {
  const params = new URLSearchParams();
  if (options?.cwd != null && options.cwd !== '') {
    params.set('cwd', options.cwd);
  }
  if (options?.sessionId != null && options.sessionId !== '') {
    params.set('sessionId', options.sessionId);
  }
  if (options?.repo != null && options.repo !== '') {
    params.set('repo', options.repo);
  }
  if (options?.headSha != null && options.headSha !== '') {
    params.set('headSha', options.headSha);
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export async function fetchWorkspaceGitHubPrReviewGuide(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  options?: DaemonWorkspacePrReviewGuideFetchOptions,
): Promise<DaemonGitHubPrReviewGuideResponse> {
  assertPositivePrNumber(prNumber);
  const body = await client.workspaceJsonRequest<unknown>(
    encodeURIComponent(workspaceSelector),
    `/github/prs/${prNumber}/review-guide${buildReviewGuideQuery(options)}`,
    'GET /workspaces/:workspace/github/prs/:number/review-guide',
    {
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_REVIEW_GUIDE_READ_TIMEOUT_MS,
      ...(options?.signal ? { signal: options.signal } : {}),
    },
  );
  if (!isDaemonGitHubPrReviewGuideResponse(body)) {
    throw new Error('Daemon returned an invalid PR review guide response');
  }
  return body;
}

export async function generateWorkspaceGitHubPrReviewGuide(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  options?: DaemonWorkspacePrReviewGuideGenerateOptions,
): Promise<DaemonGitHubPrReviewGuideResponse> {
  assertPositivePrNumber(prNumber);
  const body = await client.workspaceJsonRequest<unknown>(
    encodeURIComponent(workspaceSelector),
    `/github/prs/${prNumber}/review-guide${buildReviewGuideQuery(options)}`,
    'POST /workspaces/:workspace/github/prs/:number/review-guide',
    {
      method: 'POST',
      body: options?.force === true ? { force: true } : {},
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_REVIEW_GUIDE_GENERATE_TIMEOUT_MS,
      ...(options?.signal ? { signal: options.signal } : {}),
    },
  );
  if (!isDaemonGitHubPrReviewGuideResponse(body)) {
    throw new Error('Daemon returned an invalid PR review guide response');
  }
  return body;
}
