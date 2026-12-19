/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionGitIntent } from '../GitModePopover';

export interface WorktreeCreateRequest {
  slug?: string;
  baseRef?: string;
  branch?: string;
}

export function buildWorktreeCreateRequest(
  requestsWorktree: boolean,
  intent: SessionGitIntent,
): WorktreeCreateRequest | undefined {
  if (!requestsWorktree || intent.mode !== 'worktree') {
    return undefined;
  }
  return {
    slug: intent.slug,
    ...(intent.baseRef ? { baseRef: intent.baseRef } : {}),
    ...(intent.branch ? { branch: intent.branch } : {}),
  };
}
