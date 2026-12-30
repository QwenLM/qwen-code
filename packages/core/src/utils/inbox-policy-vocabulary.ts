/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const INBOX_AGENT_EVENT_KINDS = [
  'permission_requested',
  'question_asked',
  'turn_errored',
  'sub_session_failed',
  'turn_completed',
  'sub_session_completed',
  'pr_attention',
  'pr_ready_to_merge',
  'pr_merged_cleanup',
  'daemon_issue',
] as const;

export const INBOX_AGENT_PR_SIGNALS = [
  'conflict',
  'failingCi',
  'changesRequested',
  'unresolvedThreads',
  'behind',
  'mergeReady',
  'merged',
] as const;

export const INBOX_AGENT_PLAYBOOK_IDS = [
  'maintain_pr',
  'diagnose_pr_readonly',
  'resolve_pr_conflict',
  'investigate_pr_ci',
  'address_pr_review',
  'post_merge_worktree_cleanup',
  'retry_transient_error',
  'summarize_sub_session',
] as const;
