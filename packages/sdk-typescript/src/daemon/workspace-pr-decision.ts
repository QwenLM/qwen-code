/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isDaemonSessionPrBlockingReviewsResult,
  isDaemonSessionPrMergeInfo,
  isDaemonSessionPrMergeMethod,
  isDaemonSessionPrRetargetInfo,
  isDaemonSessionPrReviewId,
} from '@qwen-code/sdk-protocol/session-pr';
import type { DaemonClient } from './DaemonClient.js';
import type {
  DaemonSessionPrBlockingReviewsResult,
  DaemonSessionPrDisableAutoMergeResult,
  DaemonSessionPrDismissReviewOptions,
  DaemonSessionPrDismissReviewResult,
  DaemonSessionPrEnableAutoMergeOptions,
  DaemonSessionPrEnableAutoMergeResult,
  DaemonSessionPrMergeInfo,
  DaemonSessionPrMergeOptions,
  DaemonSessionPrMergeResult,
  DaemonSessionPrRetargetInfo,
  DaemonSessionPrRetargetOptions,
  DaemonSessionPrRetargetResult,
  DaemonSessionPrUpdateBranchOptions,
  DaemonSessionPrUpdateBranchResult,
} from './session-pr-types.js';
import {
  isDaemonWorkspacePrLabelsResult,
  isDaemonWorkspacePrRerunResult,
  isDaemonWorkspacePrReviewResult,
  isDaemonWorkspacePrStateResult,
  type DaemonWorkspacePrLabelsRequest,
  type DaemonWorkspacePrLabelsResult,
  type DaemonWorkspacePrRerunRequest,
  type DaemonWorkspacePrRerunResult,
  type DaemonWorkspacePrReviewRequest,
  type DaemonWorkspacePrReviewResult,
  type DaemonWorkspacePrStateRequest,
  type DaemonWorkspacePrStateResult,
} from './workspace-pr-actions-types.js';
import {
  isDaemonGitHubPrDecisionResponse,
  type DaemonGitHubPrDecisionResponse,
} from './workspace-pr-decision-types.js';

const WORKSPACE_PR_ACTION_TIMEOUT_MS = 90_000;
const WORKSPACE_PR_READ_TIMEOUT_MS = 200_000;
const WORKSPACE_PR_RERUN_TIMEOUT_MS = 800_000;

export interface DaemonWorkspacePrSelectorOptions {
  cwd?: string;
  sessionId?: string;
  repo?: string;
  signal?: AbortSignal;
}

export interface DaemonWorkspacePrDecisionOptions
  extends DaemonWorkspacePrSelectorOptions {
  refresh?: boolean;
}

function buildSelectorQuery(
  options?: DaemonWorkspacePrDecisionOptions,
): string {
  const params = new URLSearchParams();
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
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

function withSelectorParams(
  path: string,
  options?: DaemonWorkspacePrDecisionOptions,
): string {
  return `${path}${buildSelectorQuery(options)}`;
}

function assertPositivePrNumber(prNumber: number): void {
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error('PR number must be a positive integer');
  }
}

function encodeWorkspaceSelector(workspaceSelector: string): string {
  return encodeURIComponent(workspaceSelector);
}

export async function fetchWorkspaceGitHubPrDecision(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  options?: DaemonWorkspacePrDecisionOptions,
): Promise<DaemonGitHubPrDecisionResponse> {
  assertPositivePrNumber(prNumber);
  const body = await client.workspaceJsonRequest<unknown>(
    encodeWorkspaceSelector(workspaceSelector),
    withSelectorParams(`/github/prs/${prNumber}/decision`, options),
    'GET /workspaces/:workspace/github/prs/:number/decision',
    {
      mode: 'rest',
      conditionalGet: true,
      timeoutMs: WORKSPACE_PR_READ_TIMEOUT_MS,
      ...(options?.signal ? { signal: options.signal } : {}),
    },
  );
  if (
    !isDaemonGitHubPrDecisionResponse(body) ||
    body.decision.number !== prNumber
  ) {
    throw new Error('Daemon returned an invalid PR decision response');
  }
  return body;
}

export async function submitWorkspaceGitHubPrReview(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  request: DaemonWorkspacePrReviewRequest,
  selector?: DaemonWorkspacePrSelectorOptions,
): Promise<DaemonWorkspacePrReviewResult> {
  assertPositivePrNumber(prNumber);
  const body = await client.workspaceJsonRequest<unknown>(
    encodeWorkspaceSelector(workspaceSelector),
    withSelectorParams(`/github/prs/${prNumber}/review`, selector),
    'POST /workspaces/:workspace/github/prs/:number/review',
    {
      method: 'POST',
      body: request,
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_ACTION_TIMEOUT_MS,
      ...(selector?.signal ? { signal: selector.signal } : {}),
    },
  );
  if (!isDaemonWorkspacePrReviewResult(body)) {
    throw new Error('Daemon returned an invalid PR review response');
  }
  return body;
}

export async function changeWorkspaceGitHubPrState(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  request: DaemonWorkspacePrStateRequest,
  selector?: DaemonWorkspacePrSelectorOptions,
): Promise<DaemonWorkspacePrStateResult> {
  assertPositivePrNumber(prNumber);
  const body = await client.workspaceJsonRequest<unknown>(
    encodeWorkspaceSelector(workspaceSelector),
    withSelectorParams(`/github/prs/${prNumber}/state`, selector),
    'POST /workspaces/:workspace/github/prs/:number/state',
    {
      method: 'POST',
      body: request,
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_ACTION_TIMEOUT_MS,
      ...(selector?.signal ? { signal: selector.signal } : {}),
    },
  );
  if (!isDaemonWorkspacePrStateResult(body)) {
    throw new Error('Daemon returned an invalid PR state response');
  }
  return body;
}

export async function updateWorkspaceGitHubPrLabels(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  request: DaemonWorkspacePrLabelsRequest,
  selector?: DaemonWorkspacePrSelectorOptions,
): Promise<DaemonWorkspacePrLabelsResult> {
  assertPositivePrNumber(prNumber);
  const body = await client.workspaceJsonRequest<unknown>(
    encodeWorkspaceSelector(workspaceSelector),
    withSelectorParams(`/github/prs/${prNumber}/labels`, selector),
    'POST /workspaces/:workspace/github/prs/:number/labels',
    {
      method: 'POST',
      body: request,
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_ACTION_TIMEOUT_MS,
      ...(selector?.signal ? { signal: selector.signal } : {}),
    },
  );
  if (!isDaemonWorkspacePrLabelsResult(body)) {
    throw new Error('Daemon returned an invalid PR labels response');
  }
  return body;
}

export async function rerunWorkspaceGitHubPrFailedChecks(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  request: DaemonWorkspacePrRerunRequest,
  selector?: DaemonWorkspacePrSelectorOptions,
): Promise<DaemonWorkspacePrRerunResult> {
  assertPositivePrNumber(prNumber);
  const body = await client.workspaceJsonRequest<unknown>(
    encodeWorkspaceSelector(workspaceSelector),
    withSelectorParams(`/github/prs/${prNumber}/rerun-failed-checks`, selector),
    'POST /workspaces/:workspace/github/prs/:number/rerun-failed-checks',
    {
      method: 'POST',
      body: request,
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_RERUN_TIMEOUT_MS,
      ...(selector?.signal ? { signal: selector.signal } : {}),
    },
  );
  if (!isDaemonWorkspacePrRerunResult(body)) {
    throw new Error('Daemon returned an invalid PR rerun response');
  }
  return body;
}

export async function getWorkspaceGitHubPrMergeInfo(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  selector?: DaemonWorkspacePrSelectorOptions,
): Promise<DaemonSessionPrMergeInfo> {
  assertPositivePrNumber(prNumber);
  const body = await client.workspaceJsonRequest<unknown>(
    encodeWorkspaceSelector(workspaceSelector),
    withSelectorParams(`/github/prs/${prNumber}/merge-info`, selector),
    'GET /workspaces/:workspace/github/prs/:number/merge-info',
    {
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_READ_TIMEOUT_MS,
      ...(selector?.signal ? { signal: selector.signal } : {}),
    },
  );
  if (!isDaemonSessionPrMergeInfo(body)) {
    throw new Error('Daemon returned an invalid PR merge-info response');
  }
  return body;
}

export async function mergeWorkspaceGitHubPr(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  options: DaemonSessionPrMergeOptions & { repo?: string },
  selector?: DaemonWorkspacePrSelectorOptions,
): Promise<DaemonSessionPrMergeResult> {
  assertPositivePrNumber(prNumber);
  const body = await client.workspaceJsonRequest<unknown>(
    encodeWorkspaceSelector(workspaceSelector),
    withSelectorParams(`/github/prs/${prNumber}/merge`, selector),
    'POST /workspaces/:workspace/github/prs/:number/merge',
    {
      method: 'POST',
      body: options,
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_ACTION_TIMEOUT_MS,
      ...(selector?.signal ? { signal: selector.signal } : {}),
    },
  );
  if (typeof body !== 'object' || body === null) {
    throw new Error('Daemon returned an invalid PR merge response');
  }
  const v = body as Record<string, unknown>;
  if (
    v['merged'] !== true ||
    !isDaemonSessionPrMergeMethod(v['method']) ||
    typeof v['message'] !== 'string' ||
    (v['sha'] !== undefined && typeof v['sha'] !== 'string')
  ) {
    throw new Error('Daemon returned an invalid PR merge response');
  }
  return {
    merged: true,
    method: v['method'],
    ...(typeof v['sha'] === 'string' ? { sha: v['sha'] } : {}),
    message: v['message'],
  };
}

export async function enableWorkspaceGitHubPrAutoMerge(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  options: DaemonSessionPrEnableAutoMergeOptions & { repo?: string },
  selector?: DaemonWorkspacePrSelectorOptions,
): Promise<DaemonSessionPrEnableAutoMergeResult> {
  assertPositivePrNumber(prNumber);
  const body = await client.workspaceJsonRequest<unknown>(
    encodeWorkspaceSelector(workspaceSelector),
    withSelectorParams(`/github/prs/${prNumber}/auto-merge`, selector),
    'POST /workspaces/:workspace/github/prs/:number/auto-merge',
    {
      method: 'POST',
      body: options,
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_ACTION_TIMEOUT_MS,
      ...(selector?.signal ? { signal: selector.signal } : {}),
    },
  );
  if (typeof body !== 'object' || body === null) {
    throw new Error('Daemon returned an invalid PR auto-merge response');
  }
  const v = body as Record<string, unknown>;
  if (
    v['autoMergeEnabled'] !== true ||
    !isDaemonSessionPrMergeMethod(v['method']) ||
    (v['enabledAt'] !== undefined && typeof v['enabledAt'] !== 'string')
  ) {
    throw new Error('Daemon returned an invalid PR auto-merge response');
  }
  return {
    autoMergeEnabled: true,
    method: v['method'],
    ...(typeof v['enabledAt'] === 'string'
      ? { enabledAt: v['enabledAt'] }
      : {}),
  };
}

export async function disableWorkspaceGitHubPrAutoMerge(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  selector?: DaemonWorkspacePrSelectorOptions,
): Promise<DaemonSessionPrDisableAutoMergeResult> {
  assertPositivePrNumber(prNumber);
  const body = await client.workspaceJsonRequest<unknown>(
    encodeWorkspaceSelector(workspaceSelector),
    withSelectorParams(`/github/prs/${prNumber}/auto-merge/disable`, selector),
    'POST /workspaces/:workspace/github/prs/:number/auto-merge/disable',
    {
      method: 'POST',
      body: {},
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_ACTION_TIMEOUT_MS,
      ...(selector?.signal ? { signal: selector.signal } : {}),
    },
  );
  if (
    typeof body !== 'object' ||
    body === null ||
    (body as Record<string, unknown>)['autoMergeDisabled'] !== true
  ) {
    throw new Error(
      'Daemon returned an invalid PR auto-merge disable response',
    );
  }
  return { autoMergeDisabled: true };
}

export async function updateWorkspaceGitHubPrBranch(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  options: DaemonSessionPrUpdateBranchOptions & {
    expectedHeadSha: string;
    repo?: string;
  },
  selector?: DaemonWorkspacePrSelectorOptions,
): Promise<DaemonSessionPrUpdateBranchResult> {
  assertPositivePrNumber(prNumber);
  const body = await client.workspaceJsonRequest<unknown>(
    encodeWorkspaceSelector(workspaceSelector),
    withSelectorParams(`/github/prs/${prNumber}/update-branch`, selector),
    'POST /workspaces/:workspace/github/prs/:number/update-branch',
    {
      method: 'POST',
      body: options,
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_ACTION_TIMEOUT_MS,
      ...(selector?.signal ? { signal: selector.signal } : {}),
    },
  );
  if (typeof body !== 'object' || body === null) {
    throw new Error('Daemon returned an invalid PR branch update response');
  }
  const v = body as Record<string, unknown>;
  if (v['updated'] !== true || typeof v['message'] !== 'string') {
    throw new Error('Daemon returned an invalid PR branch update response');
  }
  return { updated: true, message: v['message'] };
}

export async function listWorkspaceGitHubPrBlockingReviews(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  selector?: DaemonWorkspacePrSelectorOptions,
): Promise<DaemonSessionPrBlockingReviewsResult> {
  assertPositivePrNumber(prNumber);
  const body = await client.workspaceJsonRequest<unknown>(
    encodeWorkspaceSelector(workspaceSelector),
    withSelectorParams(`/github/prs/${prNumber}/blocking-reviews`, selector),
    'GET /workspaces/:workspace/github/prs/:number/blocking-reviews',
    {
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_READ_TIMEOUT_MS,
      ...(selector?.signal ? { signal: selector.signal } : {}),
    },
  );
  if (!isDaemonSessionPrBlockingReviewsResult(body)) {
    throw new Error('Daemon returned an invalid PR blocking-reviews response');
  }
  return body;
}

export async function dismissWorkspaceGitHubPrReview(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  reviewId: string,
  options: DaemonSessionPrDismissReviewOptions & { repo?: string },
  selector?: DaemonWorkspacePrSelectorOptions,
): Promise<DaemonSessionPrDismissReviewResult> {
  assertPositivePrNumber(prNumber);
  if (!isDaemonSessionPrReviewId(reviewId)) {
    throw new Error('PR reviewId must be a positive numeric string');
  }
  const body = await client.workspaceJsonRequest<unknown>(
    encodeWorkspaceSelector(workspaceSelector),
    withSelectorParams(
      `/github/prs/${prNumber}/reviews/${encodeURIComponent(reviewId)}/dismiss`,
      selector,
    ),
    'POST /workspaces/:workspace/github/prs/:number/reviews/:reviewId/dismiss',
    {
      method: 'POST',
      body: options,
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_ACTION_TIMEOUT_MS,
      ...(selector?.signal ? { signal: selector.signal } : {}),
    },
  );
  if (typeof body !== 'object' || body === null) {
    throw new Error('Daemon returned an invalid PR dismiss-review response');
  }
  const v = body as Record<string, unknown>;
  if (
    v['dismissed'] !== true ||
    typeof v['reviewId'] !== 'string' ||
    !isDaemonSessionPrReviewId(v['reviewId'])
  ) {
    throw new Error('Daemon returned an invalid PR dismiss-review response');
  }
  return { dismissed: true, reviewId: v['reviewId'] };
}

export async function getWorkspaceGitHubPrRetargetInfo(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  selector?: DaemonWorkspacePrSelectorOptions,
): Promise<DaemonSessionPrRetargetInfo> {
  assertPositivePrNumber(prNumber);
  const body = await client.workspaceJsonRequest<unknown>(
    encodeWorkspaceSelector(workspaceSelector),
    withSelectorParams(`/github/prs/${prNumber}/retarget-info`, selector),
    'GET /workspaces/:workspace/github/prs/:number/retarget-info',
    {
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_READ_TIMEOUT_MS,
      ...(selector?.signal ? { signal: selector.signal } : {}),
    },
  );
  if (!isDaemonSessionPrRetargetInfo(body)) {
    throw new Error('Daemon returned an invalid PR retarget-info response');
  }
  return body;
}

export async function retargetWorkspaceGitHubPr(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  options: DaemonSessionPrRetargetOptions & { repo?: string },
  selector?: DaemonWorkspacePrSelectorOptions,
): Promise<DaemonSessionPrRetargetResult> {
  assertPositivePrNumber(prNumber);
  const body = await client.workspaceJsonRequest<unknown>(
    encodeWorkspaceSelector(workspaceSelector),
    withSelectorParams(`/github/prs/${prNumber}/retarget`, selector),
    'POST /workspaces/:workspace/github/prs/:number/retarget',
    {
      method: 'POST',
      body: options,
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_ACTION_TIMEOUT_MS,
      ...(selector?.signal ? { signal: selector.signal } : {}),
    },
  );
  if (typeof body !== 'object' || body === null) {
    throw new Error('Daemon returned an invalid PR retarget response');
  }
  const v = body as Record<string, unknown>;
  if (
    v['retargeted'] !== true ||
    typeof v['previousBaseRefName'] !== 'string' ||
    typeof v['baseRefName'] !== 'string' ||
    (v['headRefName'] !== undefined && typeof v['headRefName'] !== 'string')
  ) {
    throw new Error('Daemon returned an invalid PR retarget response');
  }
  return {
    retargeted: true,
    previousBaseRefName: v['previousBaseRefName'],
    baseRefName: v['baseRefName'],
    ...(typeof v['headRefName'] === 'string'
      ? { headRefName: v['headRefName'] }
      : {}),
  };
}
