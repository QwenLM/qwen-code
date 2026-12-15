/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonClient,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';
import type { Dispatch, SetStateAction } from 'react';
import {
  CircleDotIcon,
  GitForkIcon,
  LayersIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { useI18n } from '../i18n';
import styles from './ChatEditor.module.css';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';

function GitBranchIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="6" cy="5" r="2.5" stroke="currentColor" strokeWidth="1.8" />
      <circle cx="18" cy="6" r="2.5" stroke="currentColor" strokeWidth="1.8" />
      <circle cx="6" cy="19" r="2.5" stroke="currentColor" strokeWidth="1.8" />
      <path
        d="M6 7.5v9M8.5 12h3.25A6.25 6.25 0 0 0 18 5.75"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Tone of the compact badge dot, by descending severity. */
type BadgeTone = 'error' | 'warning' | 'accent';

export interface DerivedStatus {
  detached: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  ahead: number;
  behind: number;
  stashCount: number;
  operation?: DaemonWorkspaceGitStatus['operation'];
  dirty: boolean;
}

/**
 * Normalise a (possibly v1, possibly absent) status into zero-defaulted
 * counters. Shared with the branch picker so both surfaces read the same
 * numbers from the same object.
 */
export function deriveStatus(status?: DaemonWorkspaceGitStatus): DerivedStatus {
  const staged = status?.staged ?? 0;
  const unstaged = status?.unstaged ?? 0;
  const untracked = status?.untracked ?? 0;
  const conflicted = status?.conflicted ?? 0;
  return {
    detached: status?.detached ?? false,
    staged,
    unstaged,
    untracked,
    conflicted,
    ahead: status?.ahead ?? 0,
    behind: status?.behind ?? 0,
    stashCount: status?.stashCount ?? 0,
    operation: status?.operation,
    // Conflicted entries are uncommitted changes too — a merge where every
    // changed file is conflicted (staged=unstaged=untracked=0) is still dirty.
    dirty: staged + unstaged + untracked + conflicted > 0,
  };
}

/**
 * True once the daemon has actually computed the enriched (v2) fields;
 * `computedAt` is stamped only on that path, so its absence means the counters
 * above are defaults rather than a clean tree.
 */
export function hasComputedTreeSummary(
  status?: DaemonWorkspaceGitStatus,
): boolean {
  return status?.computedAt !== undefined;
}

/** Keep a computed snapshot when the same checkout only returns its branch. */
export function retainComputedTreeSummary(
  current: DaemonWorkspaceGitStatus | undefined,
  next: DaemonWorkspaceGitStatus,
): DaemonWorkspaceGitStatus {
  if (
    !current ||
    current.workspaceCwd !== next.workspaceCwd ||
    current.branch !== next.branch ||
    next.v !== 2 ||
    !hasComputedTreeSummary(current) ||
    hasComputedTreeSummary(next)
  ) {
    return next;
  }
  return next.worktreeSupported === undefined ||
    next.worktreeSupported === current.worktreeSupported
    ? current
    : { ...current, worktreeSupported: next.worktreeSupported };
}

/** On open, fill missing counts without overwriting a faster fresh response. */
export function seedWorkspaceGitStatus(
  client: DaemonClient,
  cwd: string,
  setStatus: Dispatch<SetStateAction<DaemonWorkspaceGitStatus | undefined>>,
) {
  let cancelled = false;
  async function readCachedStatus() {
    try {
      const cached = await client.workspaceByCwd(cwd).workspaceGit();
      if (cancelled || !hasComputedTreeSummary(cached)) return;
      setStatus((current) =>
        current ? retainComputedTreeSummary(cached, current) : cached,
      );
    } catch {
      // The concurrent blocking poll handles errors.
    }
  }
  void readCachedStatus();
  return () => {
    cancelled = true;
  };
}

/**
 * Severity tone for a status dot. The compact chip's badge and the sidebar
 * details row both read it; null when there is nothing to flag.
 */
export function gitBranchBadgeTone(s: DerivedStatus): BadgeTone | null {
  if (s.conflicted > 0) return 'error';
  if (s.operation) return 'warning';
  if (s.detached) return 'warning';
  if (s.dirty) return 'accent';
  return null;
}

type TranslateFn = ReturnType<typeof useI18n>['t'];

export function gitStatusPhrases(s: DerivedStatus, t: TranslateFn): string[] {
  const phrases: string[] = [];
  if (s.operation) phrases.push(t(`git.operation.${s.operation}`));
  if (s.detached) phrases.push(t('git.detached'));
  if (s.conflicted > 0)
    phrases.push(t('git.conflicted', { count: s.conflicted }));
  if (s.staged > 0) phrases.push(t('git.staged', { count: s.staged }));
  if (s.unstaged > 0) phrases.push(t('git.unstaged', { count: s.unstaged }));
  if (s.untracked > 0) phrases.push(t('git.untracked', { count: s.untracked }));
  if (s.ahead > 0) phrases.push(t('git.ahead', { count: s.ahead }));
  if (s.behind > 0) phrases.push(t('git.behind', { count: s.behind }));
  if (s.stashCount > 0) phrases.push(t('git.stash', { count: s.stashCount }));
  return phrases;
}

/**
 * Composed accessible label for a git branch chip, e.g.
 * "Current branch: main — 3 staged, 2 ahead". Shared by the indicator and any
 * wrapper button so the accessible name never drifts from the tooltip phrases.
 */
export function gitBranchAriaLabel(
  branch: string,
  status: DaemonWorkspaceGitStatus | undefined,
  t: TranslateFn,
): string {
  const phrases = gitStatusPhrases(deriveStatus(status), t);
  if (phrases.length > 0) {
    return `${t('git.currentBranch', { branch })} — ${phrases.join(', ')}`;
  }
  return hasComputedTreeSummary(status)
    ? `${t('git.currentBranch', { branch })} — ${t('git.clean')}`
    : t('git.currentBranch', { branch });
}

/**
 * The chip's inner content (icon + branch + status indicators), shared by the
 * interactive {@link GitBranchIndicator} and the toolbar's hidden measurement
 * replica. The replica must render the same indicators or it under-measures the
 * expanded chip, which makes the responsive compact/expanded toggle oscillate.
 */
export function GitBranchChipContent({
  branch,
  status,
  compact,
  showDetails = true,
  worktree = false,
}: {
  branch: string;
  status?: DaemonWorkspaceGitStatus;
  compact: boolean;
  showDetails?: boolean;
  worktree?: boolean;
}) {
  const { t } = useI18n();
  const s = deriveStatus(status);
  const tone = gitBranchBadgeTone(s);
  return (
    <>
      <span className={styles.gitBranchIconWrap}>
        <span className={styles.gitBranchIcon} data-web-shell-git-branch-icon>
          {worktree ? (
            <GitForkIcon size={14} strokeWidth={1.5} />
          ) : s.detached ? (
            <CircleDotIcon />
          ) : (
            <GitBranchIcon />
          )}
        </span>
        {tone && (
          <span
            className={styles.gitBranchBadgeDot}
            data-tone={tone}
            data-compact={compact ? 'true' : undefined}
            data-details-collapsed={
              !compact && !showDetails ? 'true' : undefined
            }
            aria-hidden="true"
          />
        )}
      </span>
      <span
        className={styles.gitBranchText}
        data-web-shell-git-branch-label
        data-compact={compact ? 'true' : undefined}
      >
        {branch}
      </span>
      {!compact && showDetails && (
        <span className={styles.gitBranchIndicators} aria-hidden="true">
          {s.operation && (
            <span className={styles.gitBranchOperation}>
              {t(`git.operation.${s.operation}`)}
            </span>
          )}
          {s.conflicted > 0 && (
            <span className={styles.gitBranchConflicted}>
              <TriangleAlertIcon />
              {s.conflicted}
            </span>
          )}
          {s.dirty && <span className={styles.gitBranchDirtyDot} />}
          {s.ahead > 0 && (
            <span className={styles.gitBranchAheadBehind}>↑{s.ahead}</span>
          )}
          {s.behind > 0 && (
            <span className={styles.gitBranchAheadBehind}>↓{s.behind}</span>
          )}
          {s.stashCount > 0 && (
            <span className={styles.gitBranchStash}>
              <LayersIcon />
              {s.stashCount}
            </span>
          )}
        </span>
      )}
    </>
  );
}

export function GitBranchIndicator({
  branch,
  status,
  compact = false,
  showDetails = true,
  onOpenDiff,
  worktree = false,
}: {
  branch: string;
  status?: DaemonWorkspaceGitStatus;
  compact?: boolean;
  showDetails?: boolean;
  onOpenDiff?: () => void;
  worktree?: boolean;
}) {
  const { t } = useI18n();
  const s = deriveStatus(status);

  // Localized state phrases drive both the accessible label and the tooltip,
  // so the two never drift apart.
  const phrases = gitStatusPhrases(s, t);
  const ariaLabel = gitBranchAriaLabel(branch, status, t);

  const chipClassName = `${styles.gitBranchChip} ${
    compact ? styles.gitBranchChipCompact : ''
  } ${onOpenDiff ? styles.gitBranchChipButton : ''}`;

  const chipDataAttrs = {
    'data-web-shell-git-branch': true,
    'data-detached': s.detached ? 'true' : undefined,
    'data-dirty': s.dirty ? 'true' : undefined,
    'data-operation': s.operation ?? undefined,
    'data-clickable': onOpenDiff ? 'true' : undefined,
    'data-worktree': worktree ? 'true' : undefined,
  } as const;

  const chipInner = (
    <GitBranchChipContent
      branch={branch}
      status={status}
      compact={compact}
      showDetails={showDetails}
      worktree={worktree}
    />
  );

  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          {onOpenDiff ? (
            <button
              type="button"
              className={chipClassName}
              aria-label={ariaLabel}
              onClick={onOpenDiff}
              {...chipDataAttrs}
            >
              {chipInner}
            </button>
          ) : (
            <output
              className={chipClassName}
              aria-label={ariaLabel}
              {...chipDataAttrs}
            >
              {chipInner}
            </output>
          )}
        </TooltipTrigger>
        <TooltipContent side="top">
          <div className={styles.gitBranchTooltip}>
            <div className={styles.gitBranchTooltipTitle}>
              {s.detached ? `${t('git.detached')} (${branch})` : branch}
            </div>
            {phrases.length > 0 ? (
              phrases.map((phrase) => (
                <div key={phrase} className={styles.gitBranchTooltipRow}>
                  {phrase}
                </div>
              ))
            ) : hasComputedTreeSummary(status) ? (
              <div className={styles.gitBranchTooltipRow}>{t('git.clean')}</div>
            ) : null}
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
