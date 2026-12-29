/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type PrFileDiffStatus =
  | 'added'
  | 'removed'
  | 'modified'
  | 'renamed'
  | 'copied'
  | 'changed'
  | 'unchanged';

export type PrFileNoPatchReason =
  | 'binary_or_empty'
  | 'too_large'
  | 'renamed_without_changes';

export interface PrFileDiffData {
  path: string;
  previousPath?: string;
  status: PrFileDiffStatus;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  truncated?: boolean;
  noPatchReason?: PrFileNoPatchReason;
  blobUrl?: string;
}

export interface PrFileDiffResponse {
  v: 1;
  workspaceCwd: string;
  prNumber: number;
  headSha?: string;
  fetchedAt: number;
  file: PrFileDiffData;
}

export type PrFileDiffFetcher = (
  filePath: string,
  opts?: {
    headSha?: string;
    refresh?: boolean;
    signal?: AbortSignal;
  },
) => Promise<PrFileDiffResponse>;

export type PrFileDiffLoadState =
  | { kind: 'loading' }
  | {
      kind: 'error';
      cliUnavailable: boolean;
      notFound?: boolean;
      headMismatch?: boolean;
      detail: string | null;
    }
  | { kind: 'ready'; file: PrFileDiffData };
