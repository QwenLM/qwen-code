/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface WorktreeReleasePreviewRequest {
  workspaceCwd: string;
  worktreePath: string;
}

export interface WorktreeReleaseExecuteRequest
  extends WorktreeReleasePreviewRequest {
  planId: string;
}

export interface WorktreeReleasePreview {
  worktreePath: string;
  planId: string;
  onlyDisposablePaths: readonly string[];
  releasableBytes: number;
  allowed: boolean;
  blockedReason?: string;
}

export interface WorktreeReleaseResult {
  releasedBytes: number;
  releasedPaths?: readonly string[];
}

export type WorktreeReleasePhase =
  | 'previewing'
  | 'previewed'
  | 'confirming'
  | 'executing'
  | 'success'
  | 'error'
  | 'stale';

export interface WorktreeReleaseState {
  path: string;
  phase: WorktreeReleasePhase;
  preview?: WorktreeReleasePreview;
  result?: WorktreeReleaseResult;
  message?: string;
}
