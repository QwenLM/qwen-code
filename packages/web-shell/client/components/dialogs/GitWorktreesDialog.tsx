/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  GitBranchIcon,
  Loader2Icon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
} from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonGitWorktree,
  DaemonGitWorktreeStatus,
  DaemonGitWorktreeStatusBatchItem,
  DaemonGitWorktreesResult,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Checkbox } from '../ui/checkbox';
import {
  classifyWorktreeGovernance,
  computeGovernanceCounts,
  isWorktreeStale7d,
  matchesGovernanceFilter,
  type WorktreeGovernanceEntry,
  type WorktreeGovernanceFilter,
  type WorktreeStatusEntry,
} from './worktree-cleanup/worktree-cleanup-model';
import {
  DEFAULT_CLEANUP_CONCURRENCY,
  runBatchWorktreeCleanup,
} from './worktree-cleanup/worktree-cleanup-runner';
import { WorktreeFacts } from './worktree-cleanup/WorktreeFacts';
import { WorktreeCleanupBar } from './worktree-cleanup/WorktreeCleanupBar';
import {
  WorktreeCleanupWizard,
  type WorktreeWizardState,
} from './worktree-cleanup/WorktreeCleanupWizard';
import { WorktreeScopeToggle } from './worktree-cleanup/WorktreeScopeToggle';
import {
  belongsToWorkspaceScope,
  buildWorktreeSessionDisplay,
  getWorkspaceShortName,
  sameWorkspacePath,
  type WorktreeScope,
} from './worktree-cleanup/worktree-ownership-scope';
import { WorktreeReleasePanel } from './WorktreeReleasePanel';
import type {
  WorktreeReleaseExecuteRequest,
  WorktreeReleasePreview,
  WorktreeReleasePreviewRequest,
  WorktreeReleaseResult,
  WorktreeReleaseState,
} from './worktree-release';
import cleanupStyles from './worktree-cleanup/WorktreeCleanup.module.css';
import styles from './GitWorktreesDialog.module.css';

const STATUS_CONCURRENCY = 3;
const STATUS_BATCH_SIZE = 64;
/** One identity for "no sessions", so a row's props stay equal. */
const NO_SESSIONS: DaemonSessionSummary[] = [];
const SESSION_PAGE_SIZE = 100;
// Refusals a second, explicit click can override. `worktree_remove_refused`
// is git's own refusal of a removal that changed nothing, which is forceable
// far more often than not — see the route. Hard blocks are deliberately not
// here: they are named once in HARD_BLOCK_CODES below, which every site
// consults, so the two sets cannot drift apart.
const BLOCKING_CODES = new Set([
  'worktree_dirty',
  'worktree_locked',
  'worktree_nested_repository',
  'worktree_operation_in_progress',
  'worktree_remove_refused',
  'worktree_unmerged_commits',
  'worktree_status_unknown',
]);
// Refusals force cannot clear: the route refuses them at every force level,
// so they are explained in place with their counts and warnings but never
// offered an override. Named once and consulted by the refusal classifier,
// the confirm-button gate, and the force derivation alike, so a code added
// here is honored at every site instead of re-creating a dead-end override
// or dropping structured fields at whichever site was missed.
export const HARD_BLOCK_CODES = new Set(['worktree_in_use']);

interface RemoveState {
  path: string;
  /**
   * Daemon refused without `force`: the code, its own count, git's words,
   * and the uncommitted change count when the same click would discard that
   * too without the refusal above mentioning it.
   */
  blocked?: {
    code: string;
    count: number;
    detail?: string;
    /** Running sessions whose worktree could not be read, which may be here. */
    sessionsUnknown?: number;
    /** Uncommitted work the same click would discard, whatever it refused on. */
    changes?: number;
    /** That work could not be counted, which is its own warning. */
    statusUnknown?: boolean;
    /** A halted rebase, merge, cherry-pick, revert or bisect. */
    operation?: string;
    /** HEAD of a detached worktree that no ref contains. */
    unmergedHead?: string;
    /** The checkout holds an initialised submodule with its own repository. */
    submodules?: boolean;
    /** Whether it does could not be checked, which is its own warning. */
    submodulesUnknown?: boolean;
  };
  error?: string;
  busy: boolean;
}

/** The inputs a cached classification was computed from, compared by identity. */
interface GovernanceCacheRecord {
  worktree: DaemonGitWorktree;
  rawStatus: DaemonGitWorktreeStatus | null | undefined;
  sessions: readonly DaemonSessionSummary[];
  workspaceCwd: string;
  entry: WorktreeGovernanceEntry;
}

function errorBody(error: unknown): Record<string, unknown> | null {
  const body =
    error && typeof error === 'object'
      ? (error as { body?: unknown }).body
      : undefined;
  return body && typeof body === 'object'
    ? (body as Record<string, unknown>)
    : null;
}

function errorMessage(error: unknown): string {
  const detail = errorBody(error)?.['error'];
  if (typeof detail === 'string' && detail.length > 0) return detail;
  return error instanceof Error ? error.message : String(error);
}

function baseName(target: string): string {
  return target.split(/[/\\]/).filter(Boolean).at(-1) ?? target;
}

function isBatchStatusUnsupported(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const status = (error as { status?: unknown }).status;
  if (status === 404 || status === 405 || status === 501) return true;
  const body = errorBody(error);
  const code = typeof body?.['code'] === 'string' ? body['code'] : '';
  return (
    code === 'unsupported' ||
    code === 'not_implemented' ||
    code === 'route_not_found' ||
    code.endsWith('_unsupported')
  );
}

function batchStatusUpdates(
  paths: readonly string[],
  items: readonly DaemonGitWorktreeStatusBatchItem[],
): Record<string, DaemonGitWorktreeStatus | null> {
  const byPath = new Map<string, DaemonGitWorktreeStatusBatchItem>();
  for (const item of items) byPath.set(item.path, item);
  const update: Record<string, DaemonGitWorktreeStatus | null> = {};
  for (const path of paths) {
    const item = byPath.get(path);
    if (item && 'available' in item && item.available) {
      update[path] = {
        v: 1,
        path,
        available: true,
        branch: item.branch,
        detached: item.detached,
        hasHead: item.hasHead,
        staged: item.staged,
        unstaged: item.unstaged,
        untracked: item.untracked,
        conflicted: item.conflicted,
        ahead: item.ahead,
        behind: item.behind,
      };
    } else {
      update[path] = null;
    }
  }
  return update;
}

function changeCount(status: DaemonGitWorktreeStatus): number {
  return (
    (status.staged ?? 0) +
    (status.unstaged ?? 0) +
    (status.untracked ?? 0) +
    (status.conflicted ?? 0)
  );
}

/**
 * How a refusal or a failure explains itself, or `null` when the removal is
 * neither and the wording depends on the row instead.
 *
 * Lifted out of the row because the same answer has to be said in two places:
 * in the row's panel, and — when that row is not on screen to carry it — in
 * the notice above the list. A refusal reported without its reason is the
 * one thing a refusal exists to avoid.
 */
function refusalSentence(
  t: (key: string, vars?: Record<string, string | number>) => string,
  removal: RemoveState,
): string | null {
  // Tested for presence, like the panel's shape is: an error is never empty
  // (the handler fills one in), but reading one field two ways in one render
  // is how the panel came to show the first-click wording under a failure.
  if (removal.error !== undefined) {
    return removal.error || t('gitWorktrees.removeFailed');
  }
  const blocked = removal.blocked;
  if (!blocked) return null;
  if (blocked.code === 'worktree_dirty') {
    return t('gitWorktrees.blockedDirty', { count: blocked.count });
  }
  if (blocked.code === 'worktree_in_use') {
    // Held only by sessions whose worktree could not be read: claiming they
    // are running here would be a number the daemon never found.
    if (blocked.count === 0 && blocked.sessionsUnknown) {
      return t('gitWorktrees.blockedInUseUnknown', {
        count: blocked.sessionsUnknown,
      });
    }
    return t('gitWorktrees.blockedInUse', { count: blocked.count });
  }
  if (blocked.code === 'worktree_locked') {
    return t('gitWorktrees.blockedLocked', { reason: blocked.detail ?? '' });
  }
  if (blocked.code === 'worktree_nested_repository') {
    return t(
      blocked.submodulesUnknown
        ? 'gitWorktrees.blockedSubmodulesUnknown'
        : 'gitWorktrees.blockedSubmodules',
    );
  }
  if (blocked.code === 'worktree_unmerged_commits') {
    return t('gitWorktrees.blockedUnmerged', {
      head: blocked.unmergedHead ?? '',
    });
  }
  if (blocked.code === 'worktree_operation_in_progress') {
    return t('gitWorktrees.blockedOperation', {
      operation: blocked.operation ?? '',
    });
  }
  if (blocked.code === 'worktree_remove_refused') {
    // git's own sentence says more than any wording here could, and it
    // names the override. Fall back only when the daemon sent none.
    return blocked.detail || t('gitWorktrees.blockedRefused');
  }
  return t('gitWorktrees.blockedUnknown');
}

const WorktreeRow = memo(function WorktreeRow({
  worktree,
  workspaceCwd,
  status,
  sessions,
  governance,
  selected,
  batchBusy,
  removal,
  busy,
  releaseBusy,
  onToggleSelect,
  onOpenSession,
  onPreviewRelease,
  onRemove,
  onCancelRemove,
}: {
  worktree: DaemonGitWorktree;
  workspaceCwd: string;
  status: DaemonGitWorktreeStatus | null | undefined;
  sessions: DaemonSessionSummary[];
  governance: WorktreeGovernanceEntry;
  selected: boolean;
  batchBusy: boolean;
  removal: RemoveState | null;
  /** A removal of THIS worktree is in flight, whichever row is confirming. */
  busy: boolean;
  /** An artifact release preview, confirmation, or execution is in flight. */
  releaseBusy: boolean;
  onToggleSelect: (path: string) => void;
  onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
  onPreviewRelease?: (path: string) => void;
  onRemove: (path: string, force: boolean) => void;
  onCancelRemove: () => void;
}) {
  const { t } = useI18n();
  const confirmRef = useRef<HTMLDivElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  // Not just open or shut: the panel swaps its own buttons as a confirmation
  // becomes a refusal and a refusal becomes an error, and the keyboard falls
  // out of it each time one it was on is unmounted.
  const confirmShape =
    removal === null
      ? null
      : (removal.error ?? removal.blocked?.code ?? 'confirm');
  // A rescue, not a summons: this moves the keyboard only when it has
  // nowhere to be — the button it was on was just unmounted, which leaves it
  // on the page body or on the dialog around this row. Anywhere else, the
  // user put it there: typing in the filter box while this row comes back
  // into view with its panel open, or while a refusal lands in it, is not a
  // reason to take it away.
  useEffect(() => {
    if (confirmShape === null) return;
    const active = document.activeElement;
    const row = rowRef.current;
    const lost =
      !active ||
      active === document.body ||
      (row !== null && (row.contains(active) || active.contains(row)));
    if (lost) confirmRef.current?.querySelector('button')?.focus();
  }, [confirmShape]);
  const removable = !worktree.isMain && !worktree.bare && !worktree.isWorkspace;
  const skipStatus = worktree.prunable !== undefined || worktree.bare;

  let statusNode: ReactNode = null;
  if (!skipStatus) {
    if (status === undefined) {
      statusNode = (
        <span className={styles.status} data-testid="worktree-status">
          <Loader2Icon size={11} className={styles.spin} />
        </span>
      );
    } else if (status === null || !status.available) {
      statusNode = (
        <span className={styles.status} data-testid="worktree-status">
          {t('gitWorktrees.statusError')}
        </span>
      );
    } else {
      const changes = changeCount(status);
      statusNode = (
        <span
          className={`${styles.status}${changes > 0 ? ` ${styles.statusDirty}` : ''}`}
          data-testid="worktree-status"
        >
          {changes > 0
            ? t('gitWorktrees.dirty', { count: changes })
            : t('gitWorktrees.clean')}
        </span>
      );
    }
  }

  let confirmNode: ReactNode = null;
  if (removal) {
    const refusal = refusalSentence(t, removal);
    let text: string;
    if (refusal !== null) {
      text = refusal;
    } else if (worktree.prunable !== undefined) {
      // Git has already lost this worktree, so clearing the entry is
      // bookkeeping: promising to delete a directory would be wrong either
      // way — it is usually gone already, and where it survives its files are
      // left alone. What does go is the bookkeeping git kept for it, which is
      // what the wording says.
      text = t('gitWorktrees.confirmStale');
    } else if (worktree.branch === null && worktree.detached) {
      // No branch to keep, so the ordinary wording would promise one. What
      // this removal really takes is every commit nothing else points at.
      text = t('gitWorktrees.confirmDetached');
    } else {
      text = t('gitWorktrees.confirm');
    }
    // Everything else the removal would take is named here too, each its own
    // sentence (a lock reason is free-form text that need not end in
    // punctuation). For an overridable refusal the second click takes all of
    // it at once; a hard block (a live session) only explains what is at
    // stake, with no override offered.
    const blocked = removal.blocked;
    const also: string[] = [];
    if (blocked) {
      if (blocked.sessionsUnknown && blocked.count > 0) {
        also.push(
          t('gitWorktrees.blockedInUseUnknown', {
            count: blocked.sessionsUnknown,
          }),
        );
      }
      if (blocked.changes !== undefined && blocked.code !== 'worktree_dirty') {
        also.push(t('gitWorktrees.blockedDirty', { count: blocked.changes }));
      }
      if (blocked.statusUnknown && blocked.code !== 'worktree_status_unknown') {
        also.push(t('gitWorktrees.blockedUnknown'));
      }
      if (
        blocked.unmergedHead &&
        blocked.code !== 'worktree_unmerged_commits'
      ) {
        also.push(
          t('gitWorktrees.blockedUnmerged', { head: blocked.unmergedHead }),
        );
      }
      if (blocked.code !== 'worktree_nested_repository') {
        if (blocked.submodules) {
          also.push(t('gitWorktrees.blockedSubmodules'));
        } else if (blocked.submodulesUnknown) {
          also.push(t('gitWorktrees.blockedSubmodulesUnknown'));
        }
      }
      if (
        blocked.operation &&
        blocked.code !== 'worktree_operation_in_progress'
      ) {
        also.push(
          t('gitWorktrees.blockedOperation', { operation: blocked.operation }),
        );
      }
    }
    confirmNode = (
      <div className={styles.confirm} role="alert" ref={confirmRef}>
        <span
          className={`${styles.confirmText}${removal.error !== undefined ? ` ${styles.error}` : ''}`}
        >
          <span className={styles.sentence}>{text}</span>
          {also.map((sentence) => (
            <span key={sentence} className={styles.sentence}>
              {sentence}
            </span>
          ))}
        </span>
        <div className={styles.confirmActions}>
          <button
            type="button"
            className={styles.btn}
            disabled={removal.busy || busy}
            onClick={onCancelRemove}
          >
            {t('gitWorktrees.cancel')}
          </button>
          {/* A hard-block refusal (HARD_BLOCK_CODES), like a workspace living
              here: the route refuses it at every force level, so a second
              click could only re-read the same refusal. Explain it, but offer
              no dead-end "Remove anyway". */}
          {removal.error === undefined &&
            !(
              removal.blocked && HARD_BLOCK_CODES.has(removal.blocked.code)
            ) && (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnDanger}`}
                disabled={removal.busy || busy}
                onClick={() =>
                  onRemove(
                    worktree.path,
                    // A hard-block code never forces, even if the gate above
                    // were ever bypassed: force cannot clear it.
                    removal.blocked !== undefined &&
                      !HARD_BLOCK_CODES.has(removal.blocked.code),
                  )
                }
              >
                {(removal.busy || busy) && (
                  <Loader2Icon size={12} className={styles.spin} />
                )}
                {removal.busy || busy
                  ? t('gitWorktrees.removing')
                  : removal.blocked
                    ? t('gitWorktrees.removeAnyway')
                    : t('gitWorktrees.remove')}
              </button>
            )}
        </div>
      </div>
    );
  }

  const rowDisplayName = worktree.slug ?? baseName(worktree.path);
  const blockTooltip = governance.blockReason
    ? t(`worktreeOps.block.${governance.blockReason}`)
    : undefined;
  const sessionDisplay = buildWorktreeSessionDisplay(worktree, sessions);
  const hasSessionRow =
    sessionDisplay.chips.length > 0 ||
    sessionDisplay.overflowCount > 0 ||
    sessionDisplay.archivedCount > 0;
  const foreignOwnerCwd =
    !worktree.isWorkspace &&
    worktree.ownerWorkspaceCwd &&
    !sameWorkspacePath(worktree.ownerWorkspaceCwd, workspaceCwd)
      ? worktree.ownerWorkspaceCwd
      : undefined;

  return (
    <div className={styles.row} data-testid="git-worktree-row" ref={rowRef}>
      <div className={styles.rowMain}>
        <span className={cleanupStyles.rowSelectCell} title={blockTooltip}>
          <Checkbox
            checked={governance.isSafeToClean && selected}
            disabled={!governance.isSafeToClean || batchBusy}
            aria-label={t('worktreeOps.select.rowLabel', {
              name: rowDisplayName,
            })}
            onCheckedChange={() => {
              if (governance.isSafeToClean) onToggleSelect(worktree.path);
            }}
          />
        </span>
        <span className={styles.name} title={worktree.path}>
          {rowDisplayName}
        </span>
        {worktree.isMain && (
          <span className={`${styles.badge} ${styles.badgeMain}`}>
            {t('gitWorktrees.main')}
          </span>
        )}
        {governance.isCurrentWorkspaceCheckout && (
          <span className={`${styles.badge} ${styles.badgeMain}`}>
            {t('gitWorktrees.current')}
          </span>
        )}
        {governance.isOtherWorkspace && (
          <span
            className={`${styles.badge} ${styles.badgeWarn}`}
            title={worktree.ownerWorkspaceCwd ?? worktree.path}
            data-testid="worktree-other-workspace-badge"
          >
            {t('worktreeOps.badge.otherWorkspace', {
              name: getWorkspaceShortName(
                worktree.ownerWorkspaceCwd ?? worktree.path,
              ),
            })}
          </span>
        )}
        {foreignOwnerCwd && (
          <span
            className={styles.badge}
            title={foreignOwnerCwd}
            data-testid="worktree-owner-badge"
          >
            {t('worktreeOps.badge.ownerWorkspace', {
              name: getWorkspaceShortName(foreignOwnerCwd),
            })}
          </span>
        )}
        {worktree.locked !== undefined && (
          <span
            className={`${styles.badge} ${styles.badgeWarn}`}
            title={worktree.locked || undefined}
          >
            {t('gitWorktrees.locked')}
          </span>
        )}
        {worktree.prunable !== undefined && (
          <span
            className={`${styles.badge} ${styles.badgeWarn}`}
            title={worktree.prunable || undefined}
          >
            {t('gitWorktrees.prunable')}
          </span>
        )}
        {governance.terminalPrState === 'merged' && (
          <span className={cleanupStyles.tagMerged}>
            {t('worktreeOps.badge.mergedPr')}
          </span>
        )}
        {governance.terminalPrState === 'closed' && (
          <span className={cleanupStyles.tagClosed}>
            {t('worktreeOps.badge.closedPr')}
          </span>
        )}
        {governance.hasRunningSession && (
          <span className={cleanupStyles.tagRunning}>
            {t('worktreeOps.badge.runningSession')}
          </span>
        )}
        {governance.hasOtherWorkspaceActiveSession &&
          !governance.hasRunningSession && (
            <span className={cleanupStyles.tagRunning}>
              {t('worktreeOps.badge.otherWorkspaceSession')}
            </span>
          )}
        {governance.isStale7d && (
          <span className={cleanupStyles.tagStale}>
            {t('worktreeOps.badge.stale7d')}
          </span>
        )}
        {worktree.hasNodeModules && (
          <span
            className={cleanupStyles.tagArtifact}
            data-testid="worktree-artifact-node-modules"
          >
            node_modules
          </span>
        )}
        {worktree.hasDist && (
          <span
            className={cleanupStyles.tagArtifact}
            data-testid="worktree-artifact-dist"
          >
            dist
          </span>
        )}
        <span className={styles.branch}>
          <GitBranchIcon size={11} />
          {/* The only other truncated text in the row carries a title; a
              branch name is just as likely to be the part that is cut. */}
          <span
            className={styles.branchName}
            title={worktree.branch ?? undefined}
          >
            {worktree.branch ??
              (worktree.detached
                ? t('gitWorktrees.detached')
                : t('gitWorktrees.bare'))}
          </span>
        </span>
        {worktree.head && (
          <span className={styles.meta} title={worktree.head}>
            {worktree.head.slice(0, 7)}
          </span>
        )}
        {statusNode}
        <span className={styles.spacer} />
        {onPreviewRelease && removable && !removal && (
          <button
            type="button"
            className={styles.releaseBtn}
            disabled={batchBusy || busy || releaseBusy}
            onClick={() => onPreviewRelease(worktree.path)}
            aria-label={t('worktreeOps.release.previewLabel', {
              name: worktree.slug ?? baseName(worktree.path),
            })}
            data-testid="worktree-release-preview-trigger"
          >
            {t('worktreeOps.release.preview')}
          </button>
        )}
        {removable && !removal && !busy && (
          <button
            type="button"
            className={styles.removeBtn}
            onClick={() => onRemove(worktree.path, false)}
            aria-label={t('gitWorktrees.removeLabel', {
              name: worktree.slug ?? baseName(worktree.path),
            })}
          >
            <Trash2Icon size={13} />
          </button>
        )}
      </div>
      <div className={styles.path}>{worktree.path}</div>
      <WorktreeFacts entry={governance} />
      {hasSessionRow && (
        <div className={styles.sessions}>
          {sessionDisplay.chips.map((chip) => (
            <button
              key={chip.sessionId}
              type="button"
              className={`${styles.sessionChip}${chip.isLive ? ` ${styles.sessionLive}` : ''}`}
              title={chip.title}
              disabled={!onOpenSession}
              onClick={() => {
                if (!onOpenSession) return;
                if (
                  chip.workspaceCwd &&
                  !sameWorkspacePath(chip.workspaceCwd, workspaceCwd)
                ) {
                  onOpenSession(chip.sessionId, chip.workspaceCwd);
                } else {
                  onOpenSession(chip.sessionId);
                }
              }}
            >
              {chip.title}
            </button>
          ))}
          {sessionDisplay.overflowCount > 0 && (
            <span
              className={styles.sessionMeta}
              data-testid="worktree-sessions-more"
            >
              {t('worktreeOps.sessions.more', {
                count: sessionDisplay.overflowCount,
              })}
            </span>
          )}
          {sessionDisplay.archivedCount > 0 && (
            <span
              className={styles.sessionMeta}
              data-testid="worktree-sessions-archived"
            >
              {t('worktreeOps.sessions.archivedCount', {
                count: sessionDisplay.archivedCount,
              })}
            </span>
          )}
        </div>
      )}
      {confirmNode}
    </div>
  );
});

export function GitWorktreesContent({
  workspaceCwd,
  onOpenSession,
  onNewWorktreeSession,
  onSubtitleChange,
  onPreviewRelease,
  onExecuteRelease,
}: {
  workspaceCwd: string;
  onPreviewRelease?: (
    request: WorktreeReleasePreviewRequest,
  ) => Promise<WorktreeReleasePreview>;
  onExecuteRelease?: (
    request: WorktreeReleaseExecuteRequest,
  ) => Promise<WorktreeReleaseResult>;
  onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
  onNewWorktreeSession?: () => void;
  onSubtitleChange?: (subtitle: string | undefined) => void;
}) {
  const { client } = useWorkspace();
  const { t } = useI18n();
  // Kept through a failed refresh only while a removal's *explanation* is on
  // screen, which is what the placeholder would otherwise replace. An
  // unanswered confirmation is not one: it would hold a list that may already
  // be missing the row a successful removal took, with its button still
  // armed. With no
  // explanation to protect, a stale list is worse than saying nothing: the
  // rows would still show a worktree the removal just took away.
  const [list, setList] = useState<DaemonGitWorktreesResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [sessions, setSessions] = useState<DaemonSessionSummary[]>([]);
  const [statuses, setStatuses] = useState<
    Record<string, DaemonGitWorktreeStatus | null>
  >({});
  const [filter, setFilter] = useState('');
  const [scope, setScope] = useState<WorktreeScope>('this_workspace');
  const [governanceFilter, setGovernanceFilter] =
    useState<WorktreeGovernanceFilter>('all');
  const [selectedPaths, setSelectedPaths] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [wizard, setWizard] = useState<WorktreeWizardState>({ stage: 'idle' });
  const [release, setRelease] = useState<WorktreeReleaseState | null>(null);
  const releaseRequestSeq = useRef(0);
  const batchAbortRef = useRef<AbortController | null>(null);
  const [removal, setRemoval] = useState<RemoveState | null>(null);
  // Outlives the row it is about: the removal succeeded, so the refresh that
  // follows drops that row, and a message rendered inside it would go with it.
  const [notice, setNotice] = useState<string | null>(null);
  // Removals in flight, by path. A confirmation can only be open on one row,
  // so without this a row whose request is outstanding re-arms its trash
  // button the moment the user opens a confirmation somewhere else.
  const [removing, setRemoving] = useState<readonly string[]>([]);
  // Which row is confirming, read synchronously: a request settles long after
  // the render that issued it, and the answer has to reach the row it is
  // about or, failing that, somewhere the user will see it.
  const confirmPathRef = useRef<string | null>(null);
  // Which request each path's answer is for. An answer is only ever applied
  // by the request that is still the latest for its path in the repository
  // on screen: switching away and back leaves the workspace the same, and
  // an older request's answer landing in a newer one's panel re-arms a
  // destructive button over a request that has not been answered yet.
  const requestSeq = useRef(0);
  // Paths git has let go of since the list on screen was read. Filtered out
  // of view rather than out of the list itself: a new list object would
  // send every remaining row back to git for its state, one process each.
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const latestRequest = useRef(new Map<string, number>());
  // Which repository the rows belong to. A request that is no longer the
  // latest for its path may not touch the panel or the in-flight mark — a
  // newer one owns those — but a success it reports is still a fact about
  // this repository: the registration is gone, and the directory may not be.
  const shownWorkspaceRef = useRef(workspaceCwd);
  const listWorkspaceRef = useRef(workspaceCwd);
  const [generation, setGeneration] = useState(0);
  const statusesRef = useRef<Record<string, DaemonGitWorktreeStatus | null>>(
    {},
  );
  const governanceCacheRef = useRef(new Map<string, GovernanceCacheRecord>());
  const batchUnsupportedRef = useRef(false);
  const statusEpochRef = useRef(0);

  const updateStatuses = useCallback(
    (update: Record<string, DaemonGitWorktreeStatus | null>) => {
      statusesRef.current = { ...statusesRef.current, ...update };
      setStatuses(statusesRef.current);
    },
    [],
  );

  const resetStatuses = useCallback(() => {
    statusEpochRef.current += 1;
    statusesRef.current = {};
    setStatuses({});
  }, []);

  // Clear failed probes with the list update so a retry is pending from the
  // first render, before the status effect starts its request.
  const pruneStatuses = useCallback((keep: (path: string) => boolean) => {
    const prev = statusesRef.current;
    const next: Record<string, DaemonGitWorktreeStatus | null> = {};
    let changed = false;
    for (const [key, value] of Object.entries(prev)) {
      if (value !== null && keep(key)) next[key] = value;
      else changed = true;
    }
    if (!changed) return;
    statusesRef.current = next;
    setStatuses(next);
  }, []);

  const removePathsLocally = useCallback(
    (paths: ReadonlySet<string>) => {
      if (paths.size === 0) return;
      statusEpochRef.current += 1;
      setList((prev) =>
        prev
          ? {
              ...prev,
              worktrees: prev.worktrees.filter((w) => !paths.has(w.path)),
            }
          : prev,
      );
      pruneStatuses((path) => !paths.has(path));
      setSelectedPaths((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const path of paths) {
          if (next.delete(path)) changed = true;
        }
        return changed ? next : prev;
      });
    },
    [pruneStatuses],
  );

  const canBatchProbeStatuses = useCallback((): boolean => {
    const ws = client.workspaceByCwd(workspaceCwd);
    return (
      !batchUnsupportedRef.current &&
      typeof ws.workspaceGitWorktreeStatuses === 'function'
    );
  }, [client, workspaceCwd]);

  useEffect(() => {
    // Another workspace is another repository: its worktrees and their state
    // have nothing to do with what is on screen, so drop both rather than
    // render the previous repository's rows until the new list lands.
    setList(null);
    resetStatuses();
    governanceCacheRef.current = new Map();
    setNotice(null);
    setRemoving([]);
    confirmPathRef.current = null;
    latestRequest.current = new Map();
    shownWorkspaceRef.current = workspaceCwd;
    setGone(new Set());
    // A confirmation is about a row of the previous repository, and it is
    // matched to rows by path — which another repository can spell the same.
    setRemoval(null);
    batchAbortRef.current?.abort();
    batchAbortRef.current = null;
    setScope('this_workspace');
    setGovernanceFilter('all');
    setSelectedPaths(new Set());
    setWizard({ stage: 'idle' });
    setRelease(null);
    releaseRequestSeq.current += 1;
  }, [client, workspaceCwd, resetStatuses]);

  useEffect(
    () => () => {
      batchAbortRef.current?.abort();
      batchAbortRef.current = null;
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(false);
    const ws = client.workspaceByCwd(workspaceCwd);
    void Promise.all([
      ws.workspaceGitWorktrees(),
      ws
        .listWorkspaceSessions({ pageSize: SESSION_PAGE_SIZE })
        .catch(() => [] as DaemonSessionSummary[]),
    ])
      .then(([result, sessionList]) => {
        if (cancelled) return;
        statusEpochRef.current += 1;
        listWorkspaceRef.current = workspaceCwd;
        setList(result);
        // Read after every removal that has succeeded — each one restarts
        // this read — so it already leaves out what they took.
        setGone(new Set());
        setSessions(sessionList);
        const keep = new Set(
          result.available && canBatchProbeStatuses()
            ? result.worktrees
                .filter((w) => w.prunable === undefined && !w.bare)
                .map((w) => w.path)
            : [],
        );
        pruneStatuses((path) => keep.has(path));
      })
      .catch(() => {
        if (!cancelled) setError(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, workspaceCwd, generation, canBatchProbeStatuses, pruneStatuses]);

  // Working-tree state is one git process per worktree when probed singly;
  // fetch it after the list renders so a repository with hundreds of
  // worktrees still lists instantly. Newer daemons answer a whole chunk in
  // one request that lists the repository once, and only missing paths are
  // probed across refreshes. Older daemons (or one without the batch route)
  // fall back to the original concurrency-3 single-path probing.
  useEffect(() => {
    if (!list?.available || listWorkspaceRef.current !== workspaceCwd) return;
    let cancelled = false;
    const epoch = statusEpochRef.current;
    const isCurrent = () => !cancelled && epoch === statusEpochRef.current;
    const ws = client.workspaceByCwd(workspaceCwd);
    const liveWorktrees = list.worktrees.filter(
      (w) => w.prunable === undefined && !w.bare,
    );
    const orderedPaths = [
      ...liveWorktrees.filter((w) => belongsToWorkspaceScope(w, workspaceCwd)),
      ...liveWorktrees.filter((w) => !belongsToWorkspaceScope(w, workspaceCwd)),
    ].map((w) => w.path);

    const probeSinglePaths = async (paths: readonly string[]) => {
      const queue = [...paths];
      const worker = async () => {
        while (isCurrent()) {
          const next = queue.shift();
          if (next === undefined) return;
          let status: DaemonGitWorktreeStatus | null;
          try {
            status = await ws.workspaceGitWorktreeStatus(next);
          } catch {
            status = null;
          }
          if (!isCurrent()) return;
          updateStatuses({ [next]: status });
        }
      };
      await Promise.all(
        Array.from({ length: STATUS_CONCURRENCY }, () => worker()),
      );
    };

    if (
      batchUnsupportedRef.current ||
      typeof ws.workspaceGitWorktreeStatuses !== 'function'
    ) {
      void probeSinglePaths(orderedPaths);
      return () => {
        cancelled = true;
      };
    }

    const missingPaths = orderedPaths.filter(
      (path) => statusesRef.current[path] === undefined,
    );
    const runBatches = async () => {
      for (
        let index = 0;
        index < missingPaths.length;
        index += STATUS_BATCH_SIZE
      ) {
        if (!isCurrent()) return;
        const chunk = missingPaths.slice(index, index + STATUS_BATCH_SIZE);
        let update: Record<string, DaemonGitWorktreeStatus | null>;
        try {
          const result = await ws.workspaceGitWorktreeStatuses(chunk);
          if (!isCurrent()) return;
          update = batchStatusUpdates(chunk, result.items);
        } catch (err) {
          if (!isCurrent()) return;
          if (isBatchStatusUnsupported(err)) {
            batchUnsupportedRef.current = true;
            await probeSinglePaths(missingPaths.slice(index));
            return;
          }
          update = Object.fromEntries(chunk.map((path) => [path, null]));
        }
        if (!isCurrent()) return;
        updateStatuses(update);
      }
    };
    void runBatches();
    return () => {
      cancelled = true;
    };
  }, [client, workspaceCwd, list, updateStatuses]);

  const subtitle = list?.available
    ? t('gitWorktrees.subtitle', {
        count: list.worktrees.filter((w) => !gone.has(w.path)).length,
      })
    : undefined;
  useEffect(() => {
    onSubtitleChange?.(subtitle);
  }, [onSubtitleChange, subtitle]);

  const remove = useCallback(
    (path: string, force: boolean) => {
      const opening = !removal || removal.path !== path;
      confirmPathRef.current = path;
      setRemoval(opening ? { path, busy: false } : { ...removal, busy: true });
      if (opening) return;
      if (removing.includes(path)) return;
      setNotice(null);
      setRemoving((prev) => [...prev, path]);
      const id = (requestSeq.current += 1);
      latestRequest.current.set(path, id);
      const isCurrent = () => latestRequest.current.get(path) === id;
      // Every write below is scoped to the path it is about: by the time a
      // request settles the user may be confirming a different row, and this
      // state is what puts a "Remove anyway" button under their cursor.
      const settle = (next: RemoveState | null) => {
        if (confirmPathRef.current === path) {
          confirmPathRef.current = next?.path ?? null;
          setRemoval(next);
          return;
        }
        // The user moved to another row, so this answer has no panel to land
        // in. A refusal dropped here would be a destructive action declined
        // with nothing said about it.
        if (next?.blocked || next?.error !== undefined) {
          setNotice(
            t('gitWorktrees.refusedElsewhere', {
              name: baseName(path),
              reason: refusalSentence(t, next) ?? '',
            }),
          );
        }
      };
      const finish = () =>
        setRemoving((prev) => prev.filter((inFlight) => inFlight !== path));
      // The registration is gone, whatever the refresh that follows says or
      // however long it takes: a row left on screen until then carries a
      // live trash button for a worktree git no longer has.
      const dropRow = () => setGone((prev) => new Set(prev).add(path));
      client
        .workspaceByCwd(workspaceCwd)
        .workspaceGitRemoveWorktree(path, { force })
        .then((result) => {
          if (shownWorkspaceRef.current !== workspaceCwd) return;
          if (isCurrent()) {
            finish();
            settle(null);
          } else if (confirmPathRef.current === path) {
            // A newer request for this path owns the in-flight mark, but
            // whatever its panel says — a refusal it got while this one was
            // still deleting, or a confirmation never sent — is about a
            // worktree that is now gone.
            confirmPathRef.current = null;
            setRemoval(null);
          }
          dropRow();
          // The row is about to disappear, which on its own reads as "the
          // directory is gone" — the very thing the confirmation promised and
          // the daemon is reporting it could not do.
          if (result?.directoryRemains) {
            setNotice(
              t('gitWorktrees.keptDirectory', { name: baseName(path) }),
            );
          }
          if (canBatchProbeStatuses()) {
            removePathsLocally(new Set([path]));
          } else {
            setGeneration((g) => g + 1);
          }
        })
        .catch((err: unknown) => {
          if (!isCurrent()) return;
          finish();
          const body = errorBody(err);
          const code = typeof body?.['code'] === 'string' ? body['code'] : '';
          // Not listed any more is what the user asked for: something else —
          // another tab, the session's own cleanup, a prune — got there
          // first. Calling that a refusal would report a success as failure.
          if (code === 'worktree_not_found') {
            settle(null);
            dropRow();
            if (canBatchProbeStatuses()) {
              removePathsLocally(new Set([path]));
            } else {
              setGeneration((g) => g + 1);
            }
            return;
          }
          // Even a refusal can leave the repository changed — the daemon's
          // last resort for a stale entry takes and releases git's own locks
          // across the repository, and can prune an entry and then report the
          // refusal it found afterwards — so re-read the list rather than
          // leaving rows on screen that git no longer has.
          setGeneration((g) => g + 1);
          // A hard-block code (HARD_BLOCK_CODES) is explained here with the
          // same counts and warnings as an overridable refusal, but the row
          // offers no override for it: the route refuses it at every force
          // level (see the confirm actions). BLOCKING_CODES names only the
          // refusals a second click can actually override.
          if (BLOCKING_CODES.has(code) || HARD_BLOCK_CODES.has(code)) {
            // Chosen by code, not by which field happens to be present:
            // an in-use refusal carries both, and reading `changes` there
            // would report uncommitted work as a number of sessions.
            const field = code === 'worktree_in_use' ? 'sessions' : 'changes';
            const count = typeof body?.[field] === 'number' ? body[field] : 0;
            const detail =
              typeof body?.['detail'] === 'string'
                ? body['detail']
                : typeof body?.['reason'] === 'string'
                  ? body['reason']
                  : undefined;
            const changes =
              typeof body?.['changes'] === 'number'
                ? body['changes']
                : undefined;
            const statusUnknown = body?.['statusUnknown'] === true;
            const sessionsUnknown =
              code === 'worktree_in_use' &&
              typeof body?.['sessionsUnknown'] === 'number'
                ? body['sessionsUnknown']
                : 0;
            const operation =
              typeof body?.['operation'] === 'string'
                ? body['operation']
                : undefined;
            const unmergedHead =
              typeof body?.['unmergedHead'] === 'string'
                ? body['unmergedHead']
                : undefined;
            const submodules = body?.['submodules'] === true;
            const submodulesUnknown = body?.['submodulesUnknown'] === true;
            settle({
              path,
              blocked: {
                code,
                count,
                ...(detail ? { detail } : {}),
                ...(sessionsUnknown > 0 ? { sessionsUnknown } : {}),
                ...(changes !== undefined ? { changes } : {}),
                ...(statusUnknown ? { statusUnknown: true } : {}),
                ...(operation ? { operation } : {}),
                ...(unmergedHead ? { unmergedHead } : {}),
                ...(submodules ? { submodules: true } : {}),
                ...(submodulesUnknown ? { submodulesUnknown: true } : {}),
              },
              busy: false,
            });
            return;
          }
          // The daemon names which workspace blocks the removal, because the
          // one that does may be rooted below the worktree — and then the
          // sentence alone leaves the user with nothing to go and remove.
          if (code === 'worktree_is_workspace') {
            const root = body?.['workspaceCwd'];
            settle({
              path,
              error: t('gitWorktrees.blockedWorkspaceHere', {
                name: typeof root === 'string' ? baseName(root) : '',
              }),
              busy: false,
            });
            return;
          }
          // A classified git failure carries the machine token in `error` and
          // git's own sentence in `message`; every other shape puts the
          // sentence in `error` and has no `message`. Prefer the sentence.
          // An empty string is no sentence: git can die with nothing on
          // either stream, and passing that on renders an error as nothing.
          const said = (key: string) => {
            const value = body?.[key];
            return typeof value === 'string' && value.trim() !== ''
              ? value
              : undefined;
          };
          const message =
            said('message') ?? said('error') ?? t('gitWorktrees.removeFailed');
          settle({ path, error: message, busy: false });
        });
    },
    [
      client,
      workspaceCwd,
      removal,
      removing,
      t,
      canBatchProbeStatuses,
      removePathsLocally,
    ],
  );

  // Joined once per session list rather than re-scanned inside every row on
  // every one of the N status arrivals.
  const sessionsByPath = useMemo(() => {
    const byPath = new Map<string, DaemonSessionSummary[]>();
    for (const session of sessions) {
      const key = session.worktree?.path;
      if (key === undefined) continue;
      const bucket = byPath.get(key);
      if (bucket) bucket.push(session);
      else byPath.set(key, [session]);
    }
    return byPath;
  }, [sessions]);

  // A batch chunk replaces the whole status record, but only the paths it
  // carried changed. Classifying per path against the previous inputs keeps
  // every other row's entry object identical, so `memo(WorktreeRow)` is not
  // handed a fresh `governance` prop on each of the N arrivals. Rebuilt per
  // pass so paths that left the list drop out; a refresh brings new worktree
  // objects, which miss the cache anyway.
  const allGovernanceEntries = useMemo(() => {
    if (!list?.available) return [] as WorktreeGovernanceEntry[];
    const nowMs = Date.now();
    const prevCache = governanceCacheRef.current;
    const nextCache = new Map<string, GovernanceCacheRecord>();
    const entries: WorktreeGovernanceEntry[] = [];
    for (const worktree of list.worktrees) {
      if (gone.has(worktree.path)) continue;
      const raw = statuses[worktree.path];
      const bucket = sessionsByPath.get(worktree.path) ?? NO_SESSIONS;
      const cached = prevCache.get(worktree.path);
      // Staleness is the one output that moves with the clock rather than
      // with the inputs, so it is re-checked instead of trusted.
      if (
        cached !== undefined &&
        cached.worktree === worktree &&
        cached.rawStatus === raw &&
        cached.sessions === bucket &&
        cached.workspaceCwd === workspaceCwd &&
        isWorktreeStale7d(
          worktree,
          cached.entry.lastActivityMs,
          cached.entry.hasRunningSession,
          nowMs,
        ) === cached.entry.isStale7d
      ) {
        nextCache.set(worktree.path, cached);
        entries.push(cached.entry);
        continue;
      }
      const statusEntry: WorktreeStatusEntry =
        raw === undefined
          ? { kind: 'loading' }
          : raw === null
            ? { kind: 'error' }
            : { kind: 'ready', data: raw };
      const entry = classifyWorktreeGovernance(
        worktree,
        statusEntry,
        bucket,
        nowMs,
        workspaceCwd,
      );
      nextCache.set(worktree.path, {
        worktree,
        rawStatus: raw,
        sessions: bucket,
        workspaceCwd,
        entry,
      });
      entries.push(entry);
    }
    governanceCacheRef.current = nextCache;
    return entries;
  }, [list, gone, statuses, sessionsByPath, workspaceCwd]);

  const thisWorkspaceEntries = useMemo(
    () =>
      allGovernanceEntries.filter((entry) =>
        belongsToWorkspaceScope(entry.worktree, workspaceCwd),
      ),
    [allGovernanceEntries, workspaceCwd],
  );
  const hasMultiWorkspace =
    thisWorkspaceEntries.length < allGovernanceEntries.length;
  const effectiveScope: WorktreeScope = hasMultiWorkspace
    ? scope
    : 'all_in_repo';
  const governanceEntries =
    effectiveScope === 'this_workspace'
      ? thisWorkspaceEntries
      : allGovernanceEntries;

  const entryByPath = useMemo(() => {
    const map = new Map<string, WorktreeGovernanceEntry>();
    for (const entry of governanceEntries) {
      map.set(entry.worktree.path, entry);
    }
    return map;
  }, [governanceEntries]);

  const q = filter.trim().toLowerCase();
  const searchedEntries = useMemo(() => {
    if (!q) return governanceEntries;
    const matches = (text?: string | null) => text?.toLowerCase().includes(q);
    return governanceEntries.filter(
      ({ worktree, sessions }) =>
        matches(worktree.path) ||
        matches(worktree.branch) ||
        matches(worktree.slug) ||
        matches(worktree.ownerWorkspaceCwd) ||
        matches(worktree.sessionSummary?.primarySessionTitle) ||
        matches(worktree.sessionSummary?.primarySessionId) ||
        sessions.some(
          (session) =>
            matches(session.sessionId) ||
            matches(session.displayName) ||
            session.prs?.some(
              (pr) => matches(`#${pr.number}`) || matches(pr.url),
            ),
        ),
    );
  }, [governanceEntries, q]);
  const scopeCounts = useMemo(
    () => computeGovernanceCounts(governanceEntries),
    [governanceEntries],
  );
  const governanceCounts = useMemo(
    () =>
      searchedEntries === governanceEntries
        ? scopeCounts
        : computeGovernanceCounts(searchedEntries),
    [searchedEntries, governanceEntries, scopeCounts],
  );
  const visibleEntries = useMemo(
    () =>
      searchedEntries.filter((entry) =>
        matchesGovernanceFilter(entry, governanceFilter),
      ),
    [searchedEntries, governanceFilter],
  );
  const visible = useMemo(
    () => visibleEntries.map((entry) => entry.worktree),
    [visibleEntries],
  );

  const effectiveSelectedSafePaths = useMemo(() => {
    const valid = new Set<string>();
    for (const path of selectedPaths) {
      const entry = entryByPath.get(path);
      if (entry?.isSafeToClean) valid.add(path);
    }
    return valid;
  }, [selectedPaths, entryByPath]);

  const visibleSafeEntries = useMemo(
    () => visibleEntries.filter((entry) => entry.isSafeToClean),
    [visibleEntries],
  );
  const visibleForceEntries = useMemo(
    () =>
      visibleEntries.filter(
        (entry) => entry.isForceCleanEligible && !entry.isSafeToClean,
      ),
    [visibleEntries],
  );
  const allVisibleSafeSelected =
    visibleSafeEntries.length > 0 &&
    visibleSafeEntries.every((entry) =>
      effectiveSelectedSafePaths.has(entry.worktree.path),
    );
  const batchBusy = wizard.stage === 'running' || wizard.stage === 'preview';

  const toggleSelectPath = useCallback((path: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const selectAllVisibleSafe = useCallback(() => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      for (const entry of visibleSafeEntries) {
        next.add(entry.worktree.path);
      }
      return next;
    });
  }, [visibleSafeEntries]);

  const clearSelection = useCallback(() => {
    setSelectedPaths(new Set());
  }, []);

  const openCleanupWizard = useCallback(() => {
    if (batchBusy || removing.length > 0) return;
    const targetPaths =
      effectiveSelectedSafePaths.size > 0
        ? [...effectiveSelectedSafePaths]
        : visibleSafeEntries.map((entry) => entry.worktree.path);
    if (targetPaths.length === 0) return;
    confirmPathRef.current = null;
    setRemoval(null);
    setWizard({
      stage: 'preview',
      targetPaths,
      protectedCount:
        effectiveSelectedSafePaths.size > 0
          ? scopeCounts.blocked
          : visibleEntries.length - visibleSafeEntries.length,
    });
  }, [
    batchBusy,
    removing.length,
    effectiveSelectedSafePaths,
    scopeCounts.blocked,
    visibleEntries.length,
    visibleSafeEntries,
  ]);

  const openForceCleanupWizard = useCallback(() => {
    if (batchBusy || removing.length > 0) return;
    const forceTargetPaths = visibleForceEntries.map(
      (entry) => entry.worktree.path,
    );
    if (forceTargetPaths.length === 0) return;
    const targetPaths =
      effectiveSelectedSafePaths.size > 0
        ? [...effectiveSelectedSafePaths]
        : visibleSafeEntries.map((entry) => entry.worktree.path);
    confirmPathRef.current = null;
    setRemoval(null);
    setWizard({
      stage: 'preview',
      targetPaths,
      forceTargetPaths,
      forceConfirmed: false,
    });
  }, [
    batchBusy,
    removing.length,
    visibleForceEntries,
    effectiveSelectedSafePaths,
    visibleSafeEntries,
  ]);

  const togglePreviewPath = useCallback((path: string) => {
    setWizard((prev) => {
      if (prev.stage !== 'preview') return prev;
      const nextPaths = prev.targetPaths.filter((item) => item !== path);
      return { ...prev, targetPaths: nextPaths };
    });
    setSelectedPaths((prev) => {
      if (!prev.has(path)) return prev;
      const next = new Set(prev);
      next.delete(path);
      return next;
    });
  }, []);

  const toggleForceOptIn = useCallback(() => {
    setWizard((prev) =>
      prev.stage === 'preview'
        ? { ...prev, forceConfirmed: !prev.forceConfirmed }
        : prev,
    );
  }, []);

  const cancelPreview = useCallback(() => {
    setWizard({ stage: 'idle' });
  }, []);

  const confirmBatchCleanup = useCallback(() => {
    // An in-flight controller means a batch already owns these paths: a second
    // activation in the same tick would delete every target twice.
    if (wizard.stage !== 'preview' || batchAbortRef.current) return;
    const safeTargets = wizard.targetPaths
      .map((path) => entryByPath.get(path))
      .filter(
        (entry): entry is WorktreeGovernanceEntry =>
          entry !== undefined && entry.isSafeToClean,
      );
    const forceTargets = wizard.forceConfirmed
      ? (wizard.forceTargetPaths ?? [])
          .map((path) => entryByPath.get(path))
          .filter(
            (entry): entry is WorktreeGovernanceEntry =>
              entry !== undefined &&
              !entry.isSafeToClean &&
              entry.isForceCleanEligible,
          )
      : [];
    const targets = [...safeTargets, ...forceTargets];
    if (targets.length === 0) {
      setWizard({ stage: 'idle' });
      return;
    }
    const forcePaths = new Set(
      forceTargets.map((entry) => entry.worktree.path),
    );
    const targetWorkspace = workspaceCwd;
    const controller = new AbortController();
    batchAbortRef.current = controller;
    setWizard({
      stage: 'running',
      progress: {
        total: targets.length,
        completed: 0,
        removed: 0,
        skipped: 0,
        refused: 0,
      },
      stopping: false,
    });
    const ws = client.workspaceByCwd(targetWorkspace);
    void runBatchWorktreeCleanup(
      targets,
      (path, opts) => ws.workspaceGitRemoveWorktree(path, opts),
      {
        concurrency: DEFAULT_CLEANUP_CONCURRENCY,
        signal: controller.signal,
        forcePaths,
        onProgress: (progress) => {
          if (shownWorkspaceRef.current !== targetWorkspace) return;
          setWizard((prev) =>
            prev.stage === 'running'
              ? { stage: 'running', progress, stopping: prev.stopping }
              : prev,
          );
        },
      },
    ).then((summary) => {
      if (batchAbortRef.current === controller) {
        batchAbortRef.current = null;
      }
      if (shownWorkspaceRef.current !== targetWorkspace) return;
      const localUpdate = canBatchProbeStatuses();
      if (summary.removed.length > 0) {
        const removedSet = new Set(summary.removed.map((item) => item.path));
        setGone((prev) => {
          const next = new Set(prev);
          for (const path of removedSet) next.add(path);
          return next;
        });
        setSelectedPaths((prev) => {
          const next = new Set(prev);
          for (const path of removedSet) next.delete(path);
          return next;
        });
        if (localUpdate) removePathsLocally(removedSet);
      }
      setWizard({ stage: 'summary', summary });
      if (!localUpdate) setGeneration((g) => g + 1);
    });
  }, [
    client,
    entryByPath,
    wizard,
    workspaceCwd,
    canBatchProbeStatuses,
    removePathsLocally,
  ]);

  const stopBatchCleanup = useCallback(() => {
    batchAbortRef.current?.abort();
    setWizard((prev) =>
      prev.stage === 'running' ? { ...prev, stopping: true } : prev,
    );
  }, []);

  const dismissSummary = useCallback(() => {
    setWizard({ stage: 'idle' });
  }, []);

  const cancelRemove = useCallback(() => {
    confirmPathRef.current = null;
    setRemoval(null);
  }, []);

  // A refusal belongs to a row; if that row is not on screen — filtered out,
  // or dropped by a refresh that arrived while the request was in flight —
  // the panel it would have opened in is not there and the answer would be
  // lost. Not being on screen is the whole condition: the sentence says the
  // removal was refused while the user was looking elsewhere, which is true
  // either way, and a refusal with nowhere to land is the one case that must
  // not go unsaid.
  const strandedRemoval =
    removal &&
    (removal.blocked || removal.error !== undefined) &&
    !visible.some((w) => w.path === removal.path)
      ? removal
      : null;

  const previewTargetPaths =
    wizard.stage === 'preview' ? new Set(wizard.targetPaths) : null;
  const releaseBusy =
    release?.phase === 'previewing' ||
    release?.phase === 'confirming' ||
    release?.phase === 'executing';
  const previewRelease = useCallback(
    (worktreePath: string) => {
      if (!onPreviewRelease || releaseBusy || batchBusy) {
        return;
      }
      const id = (releaseRequestSeq.current += 1);
      setRelease({ path: worktreePath, phase: 'previewing' });
      void onPreviewRelease({ workspaceCwd, worktreePath })
        .then((preview) => {
          if (releaseRequestSeq.current !== id) return;
          setRelease({ path: worktreePath, phase: 'previewed', preview });
        })
        .catch((error: unknown) => {
          if (releaseRequestSeq.current !== id) return;
          setRelease({
            path: worktreePath,
            phase: 'error',
            message: errorMessage(error),
          });
        });
    },
    [batchBusy, onPreviewRelease, releaseBusy, workspaceCwd],
  );

  const requestReleaseConfirmation = useCallback(() => {
    setRelease((prev) =>
      prev?.phase === 'previewed' ? { ...prev, phase: 'confirming' } : prev,
    );
  }, []);

  const cancelReleaseConfirmation = useCallback(() => {
    setRelease((prev) =>
      prev?.phase === 'confirming' ? { ...prev, phase: 'previewed' } : prev,
    );
  }, []);

  const executeRelease = useCallback(() => {
    if (
      !onExecuteRelease ||
      !release?.preview ||
      release.phase !== 'confirming'
    ) {
      return;
    }
    const { path, preview } = release;
    const id = releaseRequestSeq.current;
    setRelease({ ...release, phase: 'executing' });
    void onExecuteRelease({
      workspaceCwd,
      worktreePath: path,
      planId: preview.planId,
    })
      .then((result) => {
        if (releaseRequestSeq.current !== id) return;
        setRelease({
          path,
          phase: 'success',
          preview,
          result,
        });
      })
      .catch((error: unknown) => {
        if (releaseRequestSeq.current !== id) return;
        const body = errorBody(error);
        const blockReason =
          typeof body?.['blockReason'] === 'string' ? body['blockReason'] : '';
        const code =
          blockReason === 'release_plan_stale'
            ? blockReason
            : typeof body?.['code'] === 'string'
              ? body['code']
              : blockReason;
        setRelease({
          path,
          phase: code.includes('stale') ? 'stale' : 'error',
          preview,
          message: errorMessage(error),
        });
      });
  }, [onExecuteRelease, release, workspaceCwd]);

  const closeRelease = useCallback(() => {
    releaseRequestSeq.current += 1;
    setRelease(null);
  }, []);
  // A refusal or failure being shown keeps the list on screen for it to be
  // read in, even when the refresh behind it failed.
  const answerOnScreen = Boolean(
    removal && (removal.blocked || removal.error !== undefined),
  );
  const listIsStale = error && Boolean(list) && answerOnScreen;
  let body: ReactNode;
  if (loading && !list) {
    body = (
      <div className={styles.placeholder}>{t('gitWorktrees.loading')}</div>
    );
  } else if (error && (!list || !answerOnScreen)) {
    body = <div className={styles.placeholder}>{t('gitWorktrees.error')}</div>;
  } else if (!list || !list.available) {
    body = (
      <div className={styles.placeholder}>{t('gitWorktrees.unavailable')}</div>
    );
  } else if (visibleEntries.length === 0) {
    body = (
      <div className={styles.placeholder}>
        {t(
          q
            ? 'gitWorktrees.noMatches'
            : governanceFilter !== 'all'
              ? 'worktreeOps.filter.empty'
              : 'gitWorktrees.empty',
        )}
      </div>
    );
  } else {
    body = (
      <div className={styles.list}>
        {visibleEntries.map((entry) => {
          const { worktree } = entry;
          return (
            <WorktreeRow
              key={worktree.path}
              worktree={worktree}
              workspaceCwd={workspaceCwd}
              status={statuses[worktree.path]}
              sessions={sessionsByPath.get(worktree.path) ?? NO_SESSIONS}
              governance={entry}
              selected={
                previewTargetPaths
                  ? previewTargetPaths.has(worktree.path)
                  : effectiveSelectedSafePaths.has(worktree.path)
              }
              batchBusy={batchBusy}
              removal={removal?.path === worktree.path ? removal : null}
              busy={removing.includes(worktree.path) || batchBusy}
              releaseBusy={releaseBusy}
              onToggleSelect={toggleSelectPath}
              onOpenSession={onOpenSession}
              onPreviewRelease={onPreviewRelease ? previewRelease : undefined}
              onRemove={remove}
              onCancelRemove={cancelRemove}
            />
          );
        })}
      </div>
    );
  }

  return (
    <div className={styles.content}>
      <div className={styles.toolbar}>
        <label className={styles.filter}>
          <SearchIcon size={13} />
          <input
            className={styles.filterInput}
            type="search"
            placeholder={t('worktreeOps.search')}
            aria-label={t('worktreeOps.search')}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </label>
        {list?.available && hasMultiWorkspace && (
          <WorktreeScopeToggle
            scope={scope}
            thisWorkspaceCount={thisWorkspaceEntries.length}
            allInRepoCount={allGovernanceEntries.length}
            onChange={(next) => {
              if (next === scope) return;
              if (wizard.stage === 'preview') cancelPreview();
              setScope(next);
            }}
          />
        )}
        {onNewWorktreeSession && list?.available && (
          <button
            type="button"
            className={styles.newButton}
            onClick={onNewWorktreeSession}
          >
            <PlusIcon size={13} />
            {t('gitWorktrees.newSession')}
          </button>
        )}
      </div>
      {release && (
        <WorktreeReleasePanel
          state={release}
          executeAvailable={
            Boolean(onExecuteRelease) && !batchBusy && removing.length === 0
          }
          onRequestConfirmation={requestReleaseConfirmation}
          onCancelConfirmation={cancelReleaseConfirmation}
          onExecute={executeRelease}
          onRetryPreview={() => previewRelease(release.path)}
          onClose={closeRelease}
        />
      )}
      {list?.available && governanceEntries.length > 0 && (
        <WorktreeCleanupBar
          activeFilter={governanceFilter}
          counts={governanceCounts}
          scopeSafeCount={scopeCounts.safe}
          selectedSafeCount={effectiveSelectedSafePaths.size}
          visibleSafeCount={visibleSafeEntries.length}
          forceEligibleCount={visibleForceEntries.length}
          allVisibleSafeSelected={allVisibleSafeSelected}
          busy={batchBusy || removing.length > 0}
          onFilterChange={setGovernanceFilter}
          onSelectAllSafe={selectAllVisibleSafe}
          onClearSelection={clearSelection}
          onOpenWizard={openCleanupWizard}
          onOpenForceWizard={openForceCleanupWizard}
        />
      )}
      <WorktreeCleanupWizard
        state={wizard}
        entryByPath={entryByPath}
        onTogglePreviewPath={togglePreviewPath}
        onToggleForceOptIn={toggleForceOptIn}
        onCancelPreview={cancelPreview}
        onConfirmRun={confirmBatchCleanup}
        onStopRun={stopBatchCleanup}
        onDismissSummary={dismissSummary}
      />
      {strandedRemoval !== null && (
        <div className={styles.notice} role="status">
          {t('gitWorktrees.refusedElsewhere', {
            name: baseName(strandedRemoval.path),
            reason: refusalSentence(t, strandedRemoval) ?? '',
          })}
        </div>
      )}
      {listIsStale && (
        // The rows around the refusal are from before a refresh that failed,
        // whether any of them match the filter or not; rows that look current
        // and are not are what misleads.
        <div className={styles.notice} role="status">
          {t('gitWorktrees.refreshFailed')}
        </div>
      )}
      {notice && (
        <div
          className={styles.notice}
          role="status"
          data-testid="worktree-notice"
        >
          {notice}
        </div>
      )}
      {body}
    </div>
  );
}
