/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionGitIntent } from '../GitModePopover';

// A sidebar request can outlive the draft's touched flag across workspace changes.
export const automaticWorktreeIntent = Object.freeze({
  mode: 'worktree',
} as const);

export interface WorktreeCreateRequest {
  slug?: string;
  baseRef?: string;
  branch?: string;
  lazy?: true;
}

export function buildWorktreeCreateRequest(
  requestsWorktree: boolean,
  intent: SessionGitIntent,
  allowLazy = false,
): WorktreeCreateRequest | undefined {
  if (!requestsWorktree || intent.mode !== 'worktree') {
    return undefined;
  }
  if (allowLazy && intent === automaticWorktreeIntent) {
    return { lazy: true };
  }
  return {
    slug: intent.slug,
    ...(intent.baseRef ? { baseRef: intent.baseRef } : {}),
    ...(intent.branch ? { branch: intent.branch } : {}),
  };
}
