import { useCallback, useEffect, useRef, useState } from 'react';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import {
  GitMergeIcon,
  GitPullRequestArrowIcon,
  MoreHorizontalIcon,
  ShieldCheckIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import type { PrAttentionState } from '../../utils/prAttention';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { Spinner } from '../ui/spinner';
import { DismissPrReviewDialog } from './DismissPrReviewDialog';
import { MergePrDialog } from './MergePrDialog';
import {
  canPerformSessionPrActions,
  extractPrActionErrorMessage,
  type SessionPrActionHandlers,
} from './session-pr-actions';

export interface SessionPrRowActionsProps {
  sessionId: string;
  catalogPr: DaemonSessionPrInfo;
  pr: DaemonSessionPrInfo;
  attention: PrAttentionState;
  prActions?: SessionPrActionHandlers;
  readOnly?: boolean;
  actionTabIndex?: number;
  resetSignal?: boolean;
  onPrUpdated: (
    catalogPr: DaemonSessionPrInfo,
    displayedPr: DaemonSessionPrInfo,
    updatedPr: DaemonSessionPrInfo,
  ) => void;
}

const FEEDBACK_KEEPALIVE_MS = 4_000;

export interface SessionPrRowActionsSlots {
  /** Overflow `···` menu trigger to place at the end of the PR header row. */
  menuTrigger: React.ReactNode;
  /** Contextual inline buttons, status feedback, and portaled dialogs. */
  footer: React.ReactNode;
  /** True while any portaled menu or dialog owned by this PR is open. */
  overlayOpen: boolean;
}

export function useSessionPrRowActions({
  sessionId,
  catalogPr,
  pr,
  attention,
  prActions,
  readOnly = false,
  actionTabIndex,
  resetSignal = true,
  onPrUpdated,
}: SessionPrRowActionsProps): SessionPrRowActionsSlots {
  const { t } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmUpdateOpen, setConfirmUpdateOpen] = useState(false);
  const [dismissDialogOpen, setDismissDialogOpen] = useState(false);
  const [mergeDialogOpen, setMergeDialogOpen] = useState(false);
  const [updatingBranch, setUpdatingBranch] = useState(false);
  const [feedback, setFeedback] = useState<
    { kind: 'success' | 'error'; text: string } | undefined
  >();
  const [feedbackKeepAlive, setFeedbackKeepAlive] = useState(false);
  const genRef = useRef(0);
  const updatingBranchRef = useRef(false);
  const openingDialogFromMenuRef = useRef(false);
  const feedbackKeepAliveTimerRef = useRef<number | undefined>(undefined);
  const clearFeedbackKeepAliveTimer = useCallback(() => {
    if (feedbackKeepAliveTimerRef.current !== undefined) {
      window.clearTimeout(feedbackKeepAliveTimerRef.current);
      feedbackKeepAliveTimerRef.current = undefined;
    }
  }, []);
  const showFeedback = useCallback(
    (next: { kind: 'success' | 'error'; text: string }) => {
      clearFeedbackKeepAliveTimer();
      setFeedback(next);
      setFeedbackKeepAlive(true);
      feedbackKeepAliveTimerRef.current = window.setTimeout(() => {
        feedbackKeepAliveTimerRef.current = undefined;
        setFeedbackKeepAlive(false);
      }, FEEDBACK_KEEPALIVE_MS);
    },
    [clearFeedbackKeepAliveTimer],
  );

  useEffect(() => {
    genRef.current += 1;
    updatingBranchRef.current = false;
    openingDialogFromMenuRef.current = false;
    clearFeedbackKeepAliveTimer();
    setMenuOpen(false);
    setConfirmUpdateOpen(false);
    setDismissDialogOpen(false);
    setMergeDialogOpen(false);
    setUpdatingBranch(false);
    setFeedback(undefined);
    setFeedbackKeepAlive(false);
    return () => {
      genRef.current += 1;
      updatingBranchRef.current = false;
      clearFeedbackKeepAliveTimer();
    };
  }, [catalogPr.url, clearFeedbackKeepAliveTimer, resetSignal, sessionId]);

  const hasBranchUpdateAction = Boolean(prActions?.updateBranch);
  const hasDismissReviewAction = Boolean(
    prActions?.listBlockingReviews && prActions?.dismissReview,
  );
  const mergeActions = prActions?.merge;
  const hasMergeAction = Boolean(mergeActions);
  const enabled =
    !readOnly &&
    (hasBranchUpdateAction || hasDismissReviewAction || hasMergeAction) &&
    canPerformSessionPrActions(pr);
  const hasConflict = attention.hasConflict;
  const isBehind = hasBranchUpdateAction && attention.isBehind && !hasConflict;
  const hasChangesRequested =
    hasDismissReviewAction && attention.reviewDecision === 'changes_requested';
  const showInlineMerge =
    hasMergeAction &&
    attention.isMergeReady &&
    !attention.isDraft &&
    !hasConflict;
  const hasExistingApproval =
    attention.reviewDecision === 'approved' || attention.approvedByCount > 0;

  const runUpdateBranch = useCallback(async () => {
    if (!prActions?.updateBranch || updatingBranchRef.current) return;
    if (hasConflict) {
      showFeedback({
        kind: 'error',
        text: t('sidebar.sessionPrUpdateBranchConflictHint'),
      });
      return;
    }
    const gen = genRef.current;
    updatingBranchRef.current = true;
    setUpdatingBranch(true);
    clearFeedbackKeepAliveTimer();
    setFeedbackKeepAlive(false);
    setFeedback(undefined);
    try {
      const result = await prActions.updateBranch(pr);
      if (genRef.current !== gen) return;
      if (result.pr) {
        onPrUpdated(catalogPr, pr, result.pr);
      }
      showFeedback({
        kind: 'success',
        text: t('sidebar.sessionPrUpdateBranchSucceeded'),
      });
    } catch (error) {
      if (genRef.current !== gen) return;
      showFeedback({
        kind: 'error',
        text: `${t('sidebar.sessionPrUpdateBranchFailed')} ${extractPrActionErrorMessage(error)}`,
      });
    } finally {
      if (genRef.current === gen) {
        updatingBranchRef.current = false;
        setUpdatingBranch(false);
      }
    }
  }, [
    catalogPr,
    clearFeedbackKeepAliveTimer,
    hasConflict,
    onPrUpdated,
    pr,
    prActions,
    showFeedback,
    t,
  ]);

  const requestUpdateBranch = useCallback(
    (fromMenu = false) => {
      if (updatingBranchRef.current || hasConflict) return;
      if (hasExistingApproval) {
        if (fromMenu) openingDialogFromMenuRef.current = true;
        setConfirmUpdateOpen(true);
        return;
      }
      void runUpdateBranch();
    },
    [hasConflict, hasExistingApproval, runUpdateBranch],
  );

  if (!enabled || !prActions) {
    if (!feedback) {
      return { menuTrigger: null, footer: null, overlayOpen: false };
    }
    // Preserve post-action feedback (e.g. "Pull request merged.") even after
    // the returned snapshot transitions the PR to a terminal state.
    return {
      menuTrigger: null,
      footer: (
        <div
          role="status"
          className={
            feedback.kind === 'error'
              ? 'text-xs text-destructive [overflow-wrap:anywhere]'
              : 'text-xs text-emerald-700 dark:text-emerald-400 [overflow-wrap:anywhere]'
          }
          data-web-shell-session-pr-action-feedback={feedback.kind}
        >
          {feedback.text}
        </div>
      ),
      overlayOpen: feedbackKeepAlive,
    };
  }

  // Keep the parent hover card alive while any portaled overlay is open, an
  // inline Update branch request is in flight, or result feedback is within its
  // keep-alive window so a pointer-leave during the request does not drop it.
  const overlayOpen =
    menuOpen ||
    confirmUpdateOpen ||
    dismissDialogOpen ||
    mergeDialogOpen ||
    updatingBranch ||
    feedbackKeepAlive;

  const menuTrigger = (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          tabIndex={actionTabIndex}
          aria-label={t('sidebar.sessionPrActionsMenuFor', {
            number: pr.number,
          })}
          title={t('sidebar.sessionPrActionsMenu')}
          className="shrink-0 max-md:min-h-11 max-md:min-w-11"
          data-web-shell-session-pr-actions-trigger={pr.url}
          onClick={(event) => event.stopPropagation()}
        >
          <MoreHorizontalIcon className="size-3.5" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="z-[calc(var(--web-shell-popover-z-index,1000)+1)] min-w-48"
        data-web-shell-session-pr-actions-menu={pr.number}
        onCloseAutoFocus={(event) => {
          if (openingDialogFromMenuRef.current) {
            openingDialogFromMenuRef.current = false;
            event.preventDefault();
          }
        }}
        onClick={(event) => event.stopPropagation()}
      >
        {hasBranchUpdateAction && (
          <DropdownMenuItem
            disabled={updatingBranch || hasConflict}
            data-web-shell-pr-menu-update-branch={pr.number}
            onSelect={() => {
              setMenuOpen(false);
              requestUpdateBranch(true);
            }}
          >
            <GitPullRequestArrowIcon className="size-3.5" aria-hidden="true" />
            <div className="flex flex-col">
              <span>
                {updatingBranch
                  ? t('sidebar.sessionPrUpdatingBranch')
                  : t('sidebar.sessionPrUpdateBranch')}
              </span>
              {hasConflict && (
                <span className="text-[11px] text-muted-foreground">
                  {t('sidebar.sessionPrUpdateBranchConflictHint')}
                </span>
              )}
            </div>
          </DropdownMenuItem>
        )}
        {hasChangesRequested && (
          <DropdownMenuItem
            data-web-shell-pr-menu-dismiss-review={pr.number}
            onSelect={() => {
              openingDialogFromMenuRef.current = true;
              setMenuOpen(false);
              setDismissDialogOpen(true);
            }}
          >
            <ShieldCheckIcon className="size-3.5" aria-hidden="true" />
            <span>{t('sidebar.sessionPrDismissReviewMenu')}</span>
          </DropdownMenuItem>
        )}
        {hasMergeAction && (
          <DropdownMenuItem
            data-web-shell-pr-menu-merge={pr.number}
            onSelect={() => {
              openingDialogFromMenuRef.current = true;
              setMenuOpen(false);
              setMergeDialogOpen(true);
            }}
          >
            <GitMergeIcon className="size-3.5" aria-hidden="true" />
            <span>{t('sidebar.sessionPrMergeMenu')}</span>
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const footer = (
    <>
      {(isBehind || hasChangesRequested || showInlineMerge) && (
        <div
          className="flex flex-wrap items-center gap-1.5 pt-0.5"
          data-web-shell-session-pr-quick-actions={pr.number}
        >
          {showInlineMerge && (
            <Button
              type="button"
              variant="default"
              size="sm"
              tabIndex={actionTabIndex}
              aria-label={t('sidebar.sessionPrMergeFor', {
                number: pr.number,
              })}
              className="h-7 gap-1.5 px-2 text-xs max-md:min-h-11"
              data-web-shell-session-pr-merge={pr.url}
              onClick={(event) => {
                event.stopPropagation();
                setMergeDialogOpen(true);
              }}
            >
              <GitMergeIcon className="size-3.5" aria-hidden="true" />
              <span>{t('sidebar.sessionPrMerge')}</span>
            </Button>
          )}
          {isBehind && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              tabIndex={actionTabIndex}
              disabled={updatingBranch}
              aria-busy={updatingBranch}
              aria-label={t('sidebar.sessionPrUpdateBranchFor', {
                number: pr.number,
              })}
              className="h-7 gap-1.5 px-2 text-xs max-md:min-h-11"
              data-web-shell-session-pr-update-branch={pr.url}
              onClick={(event) => {
                event.stopPropagation();
                requestUpdateBranch();
              }}
            >
              {updatingBranch ? (
                <Spinner className="size-3" />
              ) : (
                <GitPullRequestArrowIcon
                  className="size-3.5"
                  aria-hidden="true"
                />
              )}
              <span>
                {updatingBranch
                  ? t('sidebar.sessionPrUpdatingBranch')
                  : t('sidebar.sessionPrUpdateBranch')}
              </span>
            </Button>
          )}
          {hasChangesRequested && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              tabIndex={actionTabIndex}
              className="h-7 gap-1.5 px-2 text-xs max-md:min-h-11"
              data-web-shell-session-pr-dismiss-review={pr.url}
              onClick={(event) => {
                event.stopPropagation();
                setDismissDialogOpen(true);
              }}
            >
              <ShieldCheckIcon className="size-3.5" aria-hidden="true" />
              <span>{t('sidebar.sessionPrDismissReview')}</span>
            </Button>
          )}
        </div>
      )}

      {feedback && (
        <div
          role="status"
          className={
            feedback.kind === 'error'
              ? 'text-xs text-destructive [overflow-wrap:anywhere]'
              : 'text-xs text-emerald-700 dark:text-emerald-400 [overflow-wrap:anywhere]'
          }
          data-web-shell-session-pr-action-feedback={feedback.kind}
        >
          {feedback.text}
        </div>
      )}

      <Dialog
        open={confirmUpdateOpen}
        onOpenChange={(next) => !updatingBranch && setConfirmUpdateOpen(next)}
      >
        <DialogContent
          className="z-[calc(var(--web-shell-popover-z-index,1000)+1)] sm:max-w-sm"
          overlayProps={{
            className: 'z-[calc(var(--web-shell-popover-z-index,1000)+1)]',
          }}
          data-web-shell-update-branch-confirm-dialog={pr.number}
          onClick={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <DialogHeader>
            <DialogTitle>
              {t('sidebar.sessionPrUpdateBranchConfirmTitle', {
                number: pr.number,
              })}
            </DialogTitle>
            <DialogDescription>
              {t('sidebar.sessionPrUpdateBranchConfirmDesc')}
            </DialogDescription>
            {hasConflict && (
              <p
                className="text-xs text-destructive"
                data-web-shell-update-branch-confirm-conflict=""
              >
                {t('sidebar.sessionPrUpdateBranchConflictHint')}
              </p>
            )}
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={updatingBranch}
              className="max-md:min-h-11"
              onClick={() => setConfirmUpdateOpen(false)}
            >
              {t('sidebar.sessionPrActionCancel')}
            </Button>
            <Button
              type="button"
              disabled={updatingBranch || hasConflict}
              className="max-md:min-h-11"
              data-web-shell-update-branch-confirm-submit=""
              onClick={() => {
                if (hasConflict) return;
                setConfirmUpdateOpen(false);
                void runUpdateBranch();
              }}
            >
              {t('sidebar.sessionPrUpdateBranchConfirmAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {prActions.listBlockingReviews && prActions.dismissReview && (
        <DismissPrReviewDialog
          open={dismissDialogOpen}
          onOpenChange={setDismissDialogOpen}
          pr={pr}
          prActions={{
            listBlockingReviews: prActions.listBlockingReviews,
            dismissReview: prActions.dismissReview,
          }}
          onDismissed={({ dismissedCount, pr: updatedPr }) => {
            if (updatedPr) {
              onPrUpdated(catalogPr, pr, updatedPr);
            }
            showFeedback({
              kind: 'success',
              text: t('sidebar.sessionPrDismissReviewSucceeded', {
                count: dismissedCount,
              }),
            });
          }}
        />
      )}

      {mergeActions && (
        <MergePrDialog
          open={mergeDialogOpen}
          onOpenChange={setMergeDialogOpen}
          pr={pr}
          mergeActions={mergeActions}
          onActionCompleted={({ action, pr: updatedPr }) => {
            if (updatedPr) {
              onPrUpdated(catalogPr, pr, updatedPr);
            }
            showFeedback({
              kind: 'success',
              text:
                action === 'merged'
                  ? t('sidebar.sessionPrMergeSucceeded')
                  : action === 'auto_merge_enabled'
                    ? t('sidebar.sessionPrAutoMergeEnabledSucceeded')
                    : t('sidebar.sessionPrAutoMergeDisabledSucceeded'),
            });
          }}
        />
      )}
    </>
  );

  return { menuTrigger, footer, overlayOpen };
}
