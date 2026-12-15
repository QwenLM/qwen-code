/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonGitWorktree,
  DaemonGitWorktreeStatus,
  DaemonPendingInteractionOption,
  DaemonPendingPermissionInteraction,
  DaemonPendingUserQuestionInteraction,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
  DaemonWorktreeInfo,
} from '@qwen-code/sdk/daemon';
import {
  derivePrAttention,
  type PrAttentionState,
} from '../../utils/prAttention';
import { sanitizeControlChars } from '../messages/toolFormatting';

export const PR_TRIAGE_BUCKETS = [
  'ready',
  'needs_review',
  'ci_failing',
  'behind_or_conflict',
  'checks_pending',
  'closeout',
] as const;

export type PrTriageBucket = (typeof PR_TRIAGE_BUCKETS)[number];

const PR_BUCKET_ORDER: Record<PrTriageBucket, number> = {
  ready: 0,
  needs_review: 1,
  ci_failing: 2,
  behind_or_conflict: 3,
  checks_pending: 4,
  closeout: 5,
};

export interface PrTriageEntry {
  key: string;
  sessionId: string;
  workspaceCwd: string;
  workspaceLabel: string;
  sessionTitle: string;
  pr: DaemonSessionPrInfo;
  attention: PrAttentionState;
  bucket: PrTriageBucket;
  hasConflict: boolean;
  isArchived: boolean;
  worktree?: DaemonWorktreeInfo;
  updatedAtMs: number;
  needsAttentionDecision: boolean;
}

export type PrBucketCounts = Record<PrTriageBucket, number> & {
  total: number;
};

export const ATTENTION_ITEM_KINDS = [
  'permission',
  'question',
  'turn_error',
  'pr_decision',
] as const;

export type AttentionItemKind = (typeof ATTENTION_ITEM_KINDS)[number];

const ATTENTION_PRIORITY: Record<AttentionItemKind, number> = {
  permission: 0,
  question: 1,
  turn_error: 2,
  pr_decision: 3,
};

export interface AttentionTurnError {
  message: string;
  code?: string;
  errorKind?: string;
}

export interface AttentionItem {
  id: string;
  kind: AttentionItemKind;
  priority: number;
  sessionId: string;
  workspaceCwd: string;
  workspaceLabel: string;
  sessionTitle: string;
  updatedAtMs: number;
  permission?: DaemonPendingPermissionInteraction;
  question?: DaemonPendingUserQuestionInteraction;
  turnError?: AttentionTurnError;
  pr?: DaemonSessionPrInfo;
  prAttention?: PrAttentionState;
  prHasConflict?: boolean;
}

export type AttentionKindCounts = Record<AttentionItemKind, number> & {
  total: number;
};

export interface ResolvedPermissionOptions {
  approve?: DaemonPendingInteractionOption;
  allowAlways?: DaemonPendingInteractionOption;
  deny?: DaemonPendingInteractionOption;
  all: readonly DaemonPendingInteractionOption[];
}

export type WorktreeCloseoutSafety =
  | { state: 'no_worktree' }
  | { state: 'already_removed'; path: string }
  | { state: 'skipped_protected'; path: string }
  | { state: 'skipped_locked'; path: string }
  | { state: 'skipped_status_unknown'; path: string }
  | { state: 'skipped_dirty'; path: string; dirtyCount: number }
  | { state: 'removable_clean'; path: string; branch?: string };

export interface TriageBuildOptions {
  workspaces?: readonly DaemonWorkspaceCapability[];
  fallbackWorkspaceCwd?: string;
}

const ANSI_CSI_RE = new RegExp(
  `${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`,
  'g',
);

export function sanitizeTriageText(value: string | undefined): string {
  if (!value) return '';
  return sanitizeControlChars(value.replace(ANSI_CSI_RE, '')).trim();
}

export function pathBaseName(target: string): string {
  const cleaned = target.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[/\\]/).filter(Boolean);
  return parts.at(-1) ?? target;
}

/**
 * Stable DOM id fragment for a rendered triage entry. PR numbers are
 * per-repository, so two workspaces can legitimately carry the same number;
 * the workspace digest keeps `data-testid` values unique across the list.
 */
export function prTriageDomId(prNumber: number, workspaceCwd: string): string {
  const base =
    pathBaseName(workspaceCwd)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'workspace';
  let hash = 0;
  for (let index = 0; index < workspaceCwd.length; index += 1) {
    hash = (hash * 31 + workspaceCwd.charCodeAt(index)) | 0;
  }
  const digest = (hash >>> 0).toString(36).slice(-4).padStart(4, '0');
  return `${prNumber}-${base}-${digest}`;
}

export function resolveWorkspaceLabel(
  workspaceCwd: string,
  workspaces?: readonly DaemonWorkspaceCapability[],
): string {
  const matched = workspaces?.find((entry) => entry.cwd === workspaceCwd);
  const display = sanitizeTriageText(matched?.displayName);
  if (display) return display;
  return sanitizeTriageText(pathBaseName(workspaceCwd)) || workspaceCwd;
}

function parseTimestampMs(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function resolveSessionTimestampMs(session: DaemonSessionSummary): number {
  return Math.max(
    parseTimestampMs(session.recencyAt),
    parseTimestampMs(session.updatedAt),
    parseTimestampMs(session.createdAt),
  );
}

function resolveSessionTitle(session: DaemonSessionSummary): string {
  return sanitizeTriageText(session.displayName);
}

export function isPrClosedOrMerged(pr: DaemonSessionPrInfo): boolean {
  return pr.state === 'merged' || pr.state === 'closed';
}

export function hasPrConflict(
  pr: DaemonSessionPrInfo,
  attention: PrAttentionState,
): boolean {
  return attention.hasConflict || pr.activity?.mergeStateStatus === 'dirty';
}

export function isPrNeedsHumanDecision(
  pr: DaemonSessionPrInfo,
  attention: PrAttentionState,
): boolean {
  if (isPrClosedOrMerged(pr)) return false;
  return (
    attention.reviewDecision === 'changes_requested' ||
    attention.unresolvedReviewThreadsCount > 0 ||
    hasPrConflict(pr, attention)
  );
}

export function classifyPrTriageBucket(
  pr: DaemonSessionPrInfo,
  sessionId?: string,
): {
  bucket: PrTriageBucket;
  attention: PrAttentionState;
  conflict: boolean;
} {
  const attention = derivePrAttention(sessionId, pr);
  const conflict = hasPrConflict(pr, attention);
  if (isPrClosedOrMerged(pr)) {
    return { bucket: 'closeout', attention, conflict: false };
  }
  if (attention.isMergeReady) {
    return { bucket: 'ready', attention, conflict: false };
  }
  if (
    attention.reviewDecision === 'changes_requested' ||
    attention.unresolvedReviewThreadsCount > 0
  ) {
    return { bucket: 'needs_review', attention, conflict };
  }
  if (attention.hasFailingCi || attention.failingChecksCount > 0) {
    return { bucket: 'ci_failing', attention, conflict };
  }
  if (conflict || attention.isBehind) {
    return { bucket: 'behind_or_conflict', attention, conflict };
  }
  return { bucket: 'checks_pending', attention, conflict };
}

export function buildPrTriageEntries(
  sessions: readonly DaemonSessionSummary[],
  options: TriageBuildOptions = {},
): PrTriageEntry[] {
  const byKey = new Map<string, PrTriageEntry>();
  for (const session of sessions) {
    const prs = session.prs;
    if (!prs || prs.length === 0) continue;
    const workspaceCwd =
      session.workspaceCwd || options.fallbackWorkspaceCwd || '';
    const workspaceLabel = resolveWorkspaceLabel(
      workspaceCwd,
      options.workspaces,
    );
    const sessionTitle = resolveSessionTitle(session);
    const updatedAtMs = resolveSessionTimestampMs(session);
    for (const pr of prs) {
      // Review-only mentions are not this session's delivery unit.
      if (pr.source === 'review') continue;
      const { bucket, attention, conflict } = classifyPrTriageBucket(
        pr,
        session.sessionId,
      );
      const key = `${workspaceCwd}\0${session.sessionId}\0${pr.number}`;
      const entry: PrTriageEntry = {
        key,
        sessionId: session.sessionId,
        workspaceCwd,
        workspaceLabel,
        sessionTitle,
        pr,
        attention,
        bucket,
        hasConflict: conflict,
        isArchived: session.isArchived === true,
        ...(session.worktree ? { worktree: session.worktree } : {}),
        updatedAtMs,
        needsAttentionDecision: isPrNeedsHumanDecision(pr, attention),
      };
      const existing = byKey.get(key);
      if (!existing || entry.updatedAtMs >= existing.updatedAtMs) {
        byKey.set(key, entry);
      }
    }
  }
  return Array.from(byKey.values()).sort((left, right) => {
    const bucketDiff =
      PR_BUCKET_ORDER[left.bucket] - PR_BUCKET_ORDER[right.bucket];
    if (bucketDiff !== 0) return bucketDiff;
    if (left.updatedAtMs !== right.updatedAtMs) {
      return right.updatedAtMs - left.updatedAtMs;
    }
    if (left.pr.number !== right.pr.number) {
      return right.pr.number - left.pr.number;
    }
    return left.sessionId.localeCompare(right.sessionId);
  });
}

export function summarizePrBuckets(
  entries: readonly PrTriageEntry[],
): PrBucketCounts {
  const counts: PrBucketCounts = {
    ready: 0,
    needs_review: 0,
    ci_failing: 0,
    behind_or_conflict: 0,
    checks_pending: 0,
    closeout: 0,
    total: entries.length,
  };
  for (const entry of entries) {
    counts[entry.bucket] += 1;
  }
  return counts;
}

export function buildAttentionQueue(
  sessions: readonly DaemonSessionSummary[],
  options: TriageBuildOptions = {},
): AttentionItem[] {
  const byId = new Map<string, AttentionItem>();
  const record = (item: AttentionItem) => {
    const existing = byId.get(item.id);
    if (!existing || item.updatedAtMs >= existing.updatedAtMs) {
      byId.set(item.id, item);
    }
  };

  for (const session of sessions) {
    if (session.isArchived === true) continue;
    const workspaceCwd =
      session.workspaceCwd || options.fallbackWorkspaceCwd || '';
    const workspaceLabel = resolveWorkspaceLabel(
      workspaceCwd,
      options.workspaces,
    );
    const sessionTitle = resolveSessionTitle(session);
    const updatedAtMs = resolveSessionTimestampMs(session);
    const interactions = session.pendingInteractions ?? [];

    const permissionInteractions = interactions.filter(
      (entry): entry is DaemonPendingPermissionInteraction =>
        entry.kind === 'permission',
    );
    if (permissionInteractions.length > 0) {
      for (const permission of permissionInteractions) {
        record({
          id: `permission:${workspaceCwd}\0${session.sessionId}\0${permission.requestId}`,
          kind: 'permission',
          priority: ATTENTION_PRIORITY.permission,
          sessionId: session.sessionId,
          workspaceCwd,
          workspaceLabel,
          sessionTitle,
          updatedAtMs,
          permission,
        });
      }
    } else if (session.isWaitingForPermission === true) {
      record({
        id: `permission:${workspaceCwd}\0${session.sessionId}\0live`,
        kind: 'permission',
        priority: ATTENTION_PRIORITY.permission,
        sessionId: session.sessionId,
        workspaceCwd,
        workspaceLabel,
        sessionTitle,
        updatedAtMs,
      });
    }

    const questionInteractions = interactions.filter(
      (entry): entry is DaemonPendingUserQuestionInteraction =>
        entry.kind === 'user_question',
    );
    if (questionInteractions.length > 0) {
      for (const question of questionInteractions) {
        record({
          id: `question:${workspaceCwd}\0${session.sessionId}\0${question.requestId}`,
          kind: 'question',
          priority: ATTENTION_PRIORITY.question,
          sessionId: session.sessionId,
          workspaceCwd,
          workspaceLabel,
          sessionTitle,
          updatedAtMs,
          question,
        });
      }
    } else if (session.isWaitingForUserQuestion === true) {
      record({
        id: `question:${workspaceCwd}\0${session.sessionId}\0live`,
        kind: 'question',
        priority: ATTENTION_PRIORITY.question,
        sessionId: session.sessionId,
        workspaceCwd,
        workspaceLabel,
        sessionTitle,
        updatedAtMs,
      });
    }

    if (session.hasTurnError === true || session.turnError !== undefined) {
      record({
        id: `turn_error:${workspaceCwd}\0${session.sessionId}`,
        kind: 'turn_error',
        priority: ATTENTION_PRIORITY.turn_error,
        sessionId: session.sessionId,
        workspaceCwd,
        workspaceLabel,
        sessionTitle,
        updatedAtMs,
        ...(session.turnError ? { turnError: session.turnError } : {}),
      });
    }

    for (const pr of session.prs ?? []) {
      if (pr.source === 'review') continue;
      const attention = derivePrAttention(session.sessionId, pr);
      if (!isPrNeedsHumanDecision(pr, attention)) continue;
      record({
        id: `pr_decision:${workspaceCwd}\0${session.sessionId}\0${pr.number}`,
        kind: 'pr_decision',
        priority: ATTENTION_PRIORITY.pr_decision,
        sessionId: session.sessionId,
        workspaceCwd,
        workspaceLabel,
        sessionTitle,
        updatedAtMs,
        pr,
        prAttention: attention,
        prHasConflict: hasPrConflict(pr, attention),
      });
    }
  }

  return Array.from(byId.values()).sort((left, right) => {
    if (left.priority !== right.priority) {
      return left.priority - right.priority;
    }
    if (left.updatedAtMs !== right.updatedAtMs) {
      return right.updatedAtMs - left.updatedAtMs;
    }
    const sessionDiff = left.sessionId.localeCompare(right.sessionId);
    if (sessionDiff !== 0) return sessionDiff;
    return left.id.localeCompare(right.id);
  });
}

export function summarizeAttentionKinds(
  items: readonly AttentionItem[],
): AttentionKindCounts {
  const counts: AttentionKindCounts = {
    permission: 0,
    question: 0,
    turn_error: 0,
    pr_decision: 0,
    total: items.length,
  };
  for (const item of items) {
    counts[item.kind] += 1;
  }
  return counts;
}

function isRejectOption(option: DaemonPendingInteractionOption): boolean {
  const kind = option.kind?.toLowerCase() ?? '';
  const id = option.optionId.toLowerCase();
  return (
    kind.startsWith('reject') ||
    kind.includes('deny') ||
    kind.includes('cancel') ||
    id.startsWith('reject') ||
    id === 'deny' ||
    id === 'cancel'
  );
}

function isAllowAlwaysOption(option: DaemonPendingInteractionOption): boolean {
  const kind = option.kind?.toLowerCase() ?? '';
  const id = option.optionId.toLowerCase();
  return kind === 'allow_always' || id === 'allow_always';
}

function isAllowOnceOption(option: DaemonPendingInteractionOption): boolean {
  const kind = option.kind?.toLowerCase() ?? '';
  const id = option.optionId.toLowerCase();
  return (
    kind === 'allow_once' ||
    id === 'allow_once' ||
    id === 'proceed_once' ||
    id === 'approve'
  );
}

export function resolvePermissionActionOptions(
  options: readonly DaemonPendingInteractionOption[],
): ResolvedPermissionOptions {
  const approve =
    options.find(isAllowOnceOption) ??
    options.find((opt) => !isRejectOption(opt) && !isAllowAlwaysOption(opt)) ??
    options.find((opt) => !isRejectOption(opt));
  const allowAlways = options.find(
    (opt) => opt !== approve && isAllowAlwaysOption(opt),
  );
  const deny =
    options.find(
      (opt) => opt.kind === 'reject_once' || opt.optionId === 'reject_once',
    ) ?? options.find(isRejectOption);
  return {
    ...(approve ? { approve } : {}),
    ...(allowAlways ? { allowAlways } : {}),
    ...(deny ? { deny } : {}),
    all: options,
  };
}

export function normalizeWorktreePathForCompare(target: string): string {
  return target.replace(/[\\/]+$/, '');
}

export function worktreeChangeCount(status: DaemonGitWorktreeStatus): number {
  return (
    (status.staged ?? 0) +
    (status.unstaged ?? 0) +
    (status.untracked ?? 0) +
    (status.conflicted ?? 0)
  );
}

export function evaluateWorktreeCloseoutSafety(
  worktree: DaemonWorktreeInfo | undefined,
  gitWorktrees: readonly DaemonGitWorktree[],
  status: DaemonGitWorktreeStatus | undefined,
): WorktreeCloseoutSafety {
  if (!worktree?.path || Boolean(worktree.worktreeRemoved)) {
    return { state: 'no_worktree' };
  }
  const normalizedTarget = normalizeWorktreePathForCompare(worktree.path);
  const matched = gitWorktrees.find(
    (entry) => normalizeWorktreePathForCompare(entry.path) === normalizedTarget,
  );
  if (!matched) {
    return { state: 'already_removed', path: worktree.path };
  }
  if (matched.isMain || matched.isWorkspace || matched.bare) {
    return { state: 'skipped_protected', path: matched.path };
  }
  if (matched.locked !== undefined) {
    return { state: 'skipped_locked', path: matched.path };
  }
  if (!status || !status.available) {
    return { state: 'skipped_status_unknown', path: matched.path };
  }
  const dirtyCount = worktreeChangeCount(status);
  if (dirtyCount > 0) {
    return {
      state: 'skipped_dirty',
      path: matched.path,
      dirtyCount,
    };
  }
  return {
    state: 'removable_clean',
    path: matched.path,
    ...(matched.branch ? { branch: matched.branch } : {}),
  };
}
