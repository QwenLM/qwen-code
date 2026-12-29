/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const WORKSPACE_GITHUB_PR_REVIEW_GUIDE_CAPABILITY =
  'workspace_github_pr_review_guide' as const;

export type DaemonGitHubPrReviewGuideFileStatus =
  | 'added'
  | 'modified'
  | 'removed'
  | 'renamed'
  | 'copied'
  | 'changed';

export type DaemonGitHubPrReviewGuideLookCloselyKind =
  | 'risk'
  | 'tradeoff'
  | 'contract'
  | 'product'
  | 'accessibility';

export interface DaemonGitHubPrReviewGuideLookClosely {
  kind: DaemonGitHubPrReviewGuideLookCloselyKind;
  note: string;
}

export interface DaemonGitHubPrReviewGuideFileRef {
  path: string;
  previousPath?: string;
  status: DaemonGitHubPrReviewGuideFileStatus;
  additions: number;
  deletions: number;
  note?: string;
}

export interface DaemonGitHubPrReviewGuideStop {
  id: string;
  title: string;
  summary: string;
  files: DaemonGitHubPrReviewGuideFileRef[];
  changes: string[];
  lookClosely?: DaemonGitHubPrReviewGuideLookClosely;
  questions?: string[];
}

export interface DaemonGitHubPrReviewGuideMechanicalFile {
  path: string;
  previousPath?: string;
  status: DaemonGitHubPrReviewGuideFileStatus;
  additions: number;
  deletions: number;
  reason: string;
}

export interface DaemonGitHubPrReviewGuide {
  headSha: string;
  baseSha?: string;
  generatedAt: string;
  model?: string;
  summary: string;
  stops: DaemonGitHubPrReviewGuideStop[];
  mechanicalFiles: DaemonGitHubPrReviewGuideMechanicalFile[];
  totalFiles: number;
  filesTruncated?: boolean;
}

export type DaemonGitHubPrReviewGuideStatus = 'ready' | 'stale' | 'empty';

export interface DaemonGitHubPrReviewGuideResponse {
  v: 1;
  workspaceCwd: string;
  status: DaemonGitHubPrReviewGuideStatus;
  stale: boolean;
  cached: boolean;
  inFlight: boolean;
  currentHeadSha?: string;
  guide: DaemonGitHubPrReviewGuide | null;
}

const VALID_FILE_STATUSES = new Set<string>([
  'added',
  'modified',
  'removed',
  'renamed',
  'copied',
  'changed',
]);

const VALID_LOOK_CLOSELY_KINDS = new Set<string>([
  'risk',
  'tradeoff',
  'contract',
  'product',
  'accessibility',
]);

const VALID_GUIDE_STATUSES = new Set<string>(['ready', 'stale', 'empty']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function isNonNegativeInt(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

function isLookClosely(
  value: unknown,
): value is DaemonGitHubPrReviewGuideLookClosely {
  if (!isRecord(value)) return false;
  return (
    typeof value['kind'] === 'string' &&
    VALID_LOOK_CLOSELY_KINDS.has(value['kind']) &&
    typeof value['note'] === 'string'
  );
}

function isFileRef(value: unknown): value is DaemonGitHubPrReviewGuideFileRef {
  if (!isRecord(value)) return false;
  return (
    typeof value['path'] === 'string' &&
    isOptionalString(value['previousPath']) &&
    typeof value['status'] === 'string' &&
    VALID_FILE_STATUSES.has(value['status']) &&
    isNonNegativeInt(value['additions']) &&
    isNonNegativeInt(value['deletions']) &&
    isOptionalString(value['note'])
  );
}

function isStop(value: unknown): value is DaemonGitHubPrReviewGuideStop {
  if (!isRecord(value)) return false;
  return (
    typeof value['id'] === 'string' &&
    typeof value['title'] === 'string' &&
    typeof value['summary'] === 'string' &&
    Array.isArray(value['files']) &&
    value['files'].every(isFileRef) &&
    isStringArray(value['changes']) &&
    (value['lookClosely'] === undefined ||
      isLookClosely(value['lookClosely'])) &&
    (value['questions'] === undefined || isStringArray(value['questions']))
  );
}

function isMechanicalFile(
  value: unknown,
): value is DaemonGitHubPrReviewGuideMechanicalFile {
  if (!isRecord(value)) return false;
  return (
    typeof value['path'] === 'string' &&
    isOptionalString(value['previousPath']) &&
    typeof value['status'] === 'string' &&
    VALID_FILE_STATUSES.has(value['status']) &&
    isNonNegativeInt(value['additions']) &&
    isNonNegativeInt(value['deletions']) &&
    typeof value['reason'] === 'string'
  );
}

export function isDaemonGitHubPrReviewGuide(
  value: unknown,
): value is DaemonGitHubPrReviewGuide {
  if (!isRecord(value)) return false;
  return (
    typeof value['headSha'] === 'string' &&
    isOptionalString(value['baseSha']) &&
    typeof value['generatedAt'] === 'string' &&
    isOptionalString(value['model']) &&
    typeof value['summary'] === 'string' &&
    Array.isArray(value['stops']) &&
    value['stops'].every(isStop) &&
    Array.isArray(value['mechanicalFiles']) &&
    value['mechanicalFiles'].every(isMechanicalFile) &&
    isNonNegativeInt(value['totalFiles']) &&
    isOptionalBoolean(value['filesTruncated'])
  );
}

export function isDaemonGitHubPrReviewGuideResponse(
  value: unknown,
): value is DaemonGitHubPrReviewGuideResponse {
  if (!isRecord(value)) return false;
  const status = value['status'];
  const guide = value['guide'];
  if (
    value['v'] !== 1 ||
    typeof value['workspaceCwd'] !== 'string' ||
    typeof status !== 'string' ||
    !VALID_GUIDE_STATUSES.has(status) ||
    typeof value['stale'] !== 'boolean' ||
    typeof value['cached'] !== 'boolean' ||
    typeof value['inFlight'] !== 'boolean' ||
    !isOptionalString(value['currentHeadSha'])
  ) {
    return false;
  }
  if (status === 'empty') {
    return guide === null;
  }
  return guide !== null && isDaemonGitHubPrReviewGuide(guide);
}
