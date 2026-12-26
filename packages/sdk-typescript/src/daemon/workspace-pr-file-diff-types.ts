/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const WORKSPACE_GITHUB_PR_FILE_DIFF_CAPABILITY =
  'workspace_github_pr_file_diff' as const;

export type DaemonGitHubPrFileStatus =
  | 'added'
  | 'removed'
  | 'modified'
  | 'renamed'
  | 'copied'
  | 'changed'
  | 'unchanged';

export type DaemonGitHubPrFileNoPatchReason =
  | 'binary_or_empty'
  | 'too_large'
  | 'renamed_without_changes';

export interface DaemonGitHubPrFileDiff {
  path: string;
  previousPath?: string;
  status: DaemonGitHubPrFileStatus;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  truncated?: boolean;
  noPatchReason?: DaemonGitHubPrFileNoPatchReason;
  blobUrl?: string;
}

export interface DaemonGitHubPrFileDiffResponse {
  v: 1;
  workspaceCwd: string;
  prNumber: number;
  headSha?: string;
  fetchedAt: number;
  file: DaemonGitHubPrFileDiff;
}

const VALID_FILE_STATUSES = new Set<string>([
  'added',
  'removed',
  'modified',
  'renamed',
  'copied',
  'changed',
  'unchanged',
]);

const VALID_NO_PATCH_REASONS = new Set<string>([
  'binary_or_empty',
  'too_large',
  'renamed_without_changes',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function isPositiveInt(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeInt(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeFiniteNumber(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isDaemonGitHubPrFileDiff(
  value: unknown,
): value is DaemonGitHubPrFileDiff {
  if (!isRecord(value)) return false;
  const status = value['status'];
  const noPatchReason = value['noPatchReason'];
  return (
    typeof value['path'] === 'string' &&
    value['path'].length > 0 &&
    isOptionalString(value['previousPath']) &&
    typeof status === 'string' &&
    VALID_FILE_STATUSES.has(status) &&
    isNonNegativeInt(value['additions']) &&
    isNonNegativeInt(value['deletions']) &&
    isNonNegativeInt(value['changes']) &&
    isOptionalString(value['patch']) &&
    isOptionalBoolean(value['truncated']) &&
    (noPatchReason === undefined ||
      (typeof noPatchReason === 'string' &&
        VALID_NO_PATCH_REASONS.has(noPatchReason))) &&
    isOptionalString(value['blobUrl'])
  );
}

export function isDaemonGitHubPrFileDiffResponse(
  value: unknown,
): value is DaemonGitHubPrFileDiffResponse {
  if (!isRecord(value)) return false;
  return (
    value['v'] === 1 &&
    typeof value['workspaceCwd'] === 'string' &&
    isPositiveInt(value['prNumber']) &&
    isOptionalString(value['headSha']) &&
    isNonNegativeFiniteNumber(value['fetchedAt']) &&
    isDaemonGitHubPrFileDiff(value['file'])
  );
}
