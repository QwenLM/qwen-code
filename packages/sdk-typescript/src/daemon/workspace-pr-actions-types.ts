/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY =
  'workspace_github_pr_actions' as const;
export const WORKSPACE_GITHUB_PR_RETARGET_CAPABILITY =
  'workspace_github_pr_retarget' as const;

export type {
  DaemonSessionPrBlockingReview,
  DaemonSessionPrBlockingReviewsResult,
  DaemonSessionPrDisableAutoMergeResult,
  DaemonSessionPrDismissReviewOptions,
  DaemonSessionPrDismissReviewResult,
  DaemonSessionPrEnableAutoMergeOptions,
  DaemonSessionPrEnableAutoMergeResult,
  DaemonSessionPrMergeInfo,
  DaemonSessionPrMergeMethod,
  DaemonSessionPrMergeOptions,
  DaemonSessionPrMergeResult,
  DaemonSessionPrRetargetInfo,
  DaemonSessionPrRetargetOptions,
  DaemonSessionPrRetargetResult,
  DaemonSessionPrUpdateBranchOptions,
  DaemonSessionPrUpdateBranchResult,
} from './session-pr-types.js';

export const WORKSPACE_GITHUB_PR_REVIEW_BODY_MAX = 8000;
export const WORKSPACE_GITHUB_PR_LABEL_NAME_MAX = 50;
export const WORKSPACE_GITHUB_PR_LABELS_MAX = 20;
export const WORKSPACE_GITHUB_PR_RERUN_MAX = 10;
const WORKSPACE_GITHUB_PR_CURRENT_LABELS_MAX = 1000;
const WORKSPACE_GITHUB_PR_SKIPPED_RUNS_MAX = 500;
const WORKSPACE_GITHUB_PR_ROUTED_MESSAGE_MAX = 512;
const WORKSPACE_GITHUB_PR_URL_MAX = 2048;
const HEAD_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const REVIEW_ID_PATTERN = /^[1-9]\d{0,24}$/;
const RUN_ID_PATTERN = /^[1-9]\d{0,19}$/;

export type DaemonWorkspacePrReviewEvent =
  | 'APPROVE'
  | 'REQUEST_CHANGES'
  | 'COMMENT';

export interface DaemonWorkspacePrReviewRequest {
  event: DaemonWorkspacePrReviewEvent;
  expectedHeadSha: string;
  body?: string;
  repo?: string;
}

export interface DaemonWorkspacePrReviewResult {
  reviewed: true;
  reviewId?: string;
  state: string;
  commitSha?: string;
  htmlUrl?: string;
}

export type DaemonWorkspacePrStateAction =
  | 'close'
  | 'reopen'
  | 'ready'
  | 'draft';

export type DaemonWorkspacePrStateValue =
  | 'open'
  | 'draft'
  | 'closed'
  | 'merged';

export interface DaemonWorkspacePrStateRequest {
  action: DaemonWorkspacePrStateAction;
  repo?: string;
}

export interface DaemonWorkspacePrStateResult {
  action: DaemonWorkspacePrStateAction;
  state: DaemonWorkspacePrStateValue;
  isDraft: boolean;
}

export interface DaemonWorkspacePrLabelsRequest {
  add?: string[];
  remove?: string[];
  repo?: string;
}

export interface DaemonWorkspacePrLabelsResult {
  added: string[];
  removed: string[];
  currentLabels?: string[];
}

export interface DaemonWorkspacePrRerunRequest {
  expectedHeadSha: string;
  runIds?: string[];
  repo?: string;
}

export interface DaemonWorkspacePrRerunFailedRun {
  runId: string;
  message: string;
}

export interface DaemonWorkspacePrRerunResult {
  headSha: string;
  rerunRunIds: string[];
  skippedRunIds: string[];
  failedRuns: DaemonWorkspacePrRerunFailedRun[];
}

function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

function isBoundedText(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    !hasControlCharacter(value)
  );
}

function isHttpUrl(value: unknown): value is string {
  return (
    isBoundedText(value, WORKSPACE_GITHUB_PR_URL_MAX) &&
    /^https?:\/\//i.test(value)
  );
}

function isOptionalReviewFields(value: Record<string, unknown>): boolean {
  return (
    (value['reviewId'] === undefined ||
      (typeof value['reviewId'] === 'string' &&
        REVIEW_ID_PATTERN.test(value['reviewId']))) &&
    (value['commitSha'] === undefined ||
      (typeof value['commitSha'] === 'string' &&
        HEAD_SHA_PATTERN.test(value['commitSha']))) &&
    (value['htmlUrl'] === undefined || isHttpUrl(value['htmlUrl']))
  );
}

export function isDaemonWorkspacePrReviewResult(
  value: unknown,
): value is DaemonWorkspacePrReviewResult {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v['reviewed'] === true &&
    isBoundedText(v['state'], 64) &&
    isOptionalReviewFields(v)
  );
}

export function isDaemonWorkspacePrStateResult(
  value: unknown,
): value is DaemonWorkspacePrStateResult {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  const action = v['action'];
  const state = v['state'];
  return (
    (action === 'close' ||
      action === 'reopen' ||
      action === 'ready' ||
      action === 'draft') &&
    (state === 'open' ||
      state === 'draft' ||
      state === 'closed' ||
      state === 'merged') &&
    typeof v['isDraft'] === 'boolean'
  );
}

function isLabelList(value: unknown, maxLength: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= maxLength &&
    value.every((label) =>
      isBoundedText(label, WORKSPACE_GITHUB_PR_LABEL_NAME_MAX),
    )
  );
}

export function isDaemonWorkspacePrLabelsResult(
  value: unknown,
): value is DaemonWorkspacePrLabelsResult {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    isLabelList(v['added'], WORKSPACE_GITHUB_PR_LABELS_MAX) &&
    isLabelList(v['removed'], WORKSPACE_GITHUB_PR_LABELS_MAX) &&
    (v['currentLabels'] === undefined ||
      isLabelList(v['currentLabels'], WORKSPACE_GITHUB_PR_CURRENT_LABELS_MAX))
  );
}

function isRunIdList(value: unknown, maxLength: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= maxLength &&
    value.every(
      (runId) => typeof runId === 'string' && RUN_ID_PATTERN.test(runId),
    )
  );
}

function isRerunFailedRun(
  value: unknown,
): value is DaemonWorkspacePrRerunFailedRun {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['runId'] === 'string' &&
    RUN_ID_PATTERN.test(v['runId']) &&
    isBoundedText(v['message'], WORKSPACE_GITHUB_PR_ROUTED_MESSAGE_MAX)
  );
}

export function isDaemonWorkspacePrRerunResult(
  value: unknown,
): value is DaemonWorkspacePrRerunResult {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['headSha'] === 'string' &&
    HEAD_SHA_PATTERN.test(v['headSha']) &&
    isRunIdList(v['rerunRunIds'], WORKSPACE_GITHUB_PR_RERUN_MAX) &&
    isRunIdList(v['skippedRunIds'], WORKSPACE_GITHUB_PR_SKIPPED_RUNS_MAX) &&
    Array.isArray(v['failedRuns']) &&
    v['failedRuns'].length <= WORKSPACE_GITHUB_PR_RERUN_MAX &&
    v['failedRuns'].every(isRerunFailedRun)
  );
}
