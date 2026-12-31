import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import {
  GitBranchIcon,
  GitMergeIcon,
  GitPullRequestArrowIcon,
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
import { Spinner } from '../ui/spinner';
import { DismissPrReviewDialog } from './DismissPrReviewDialog';
import { MergePrDialog } from './MergePrDialog';
import { RetargetPrDialog } from './RetargetPrDialog';
import {
  canPerformSessionPrActions,
  extractPrActionErrorMessage,
  type SessionPrActionHandlers,
} from './session-pr-actions';
import type {
  SessionPrStackRetargetContext,
  StackSyncFollowUpHandler,
} from './session-pr-stack-context';

export type SessionPrCompletedAction =
  | 'update_branch'
  | 'dismiss_review'
  | 'merged'
  | 'auto_merge_enabled'
  | 'auto_merge_disabled'
  | 'retargeted';

export interface SessionPrRowActionsProps {
  sessionId: string;
  catalogPr: DaemonSessionPrInfo;
  pr: DaemonSessionPrInfo;
  attention: PrAttentionState;
  prActions?: SessionPrActionHandlers;
  stackContext?: SessionPrStackRetargetContext;
  onSendSyncFollowUp?: StackSyncFollowUpHandler;
  readOnly?: boolean;
  actionTabIndex?: number;
  resetSignal?: boolean;
  onPrUpdated: (
    catalogPr: DaemonSessionPrInfo,
    displayedPr: DaemonSessionPrInfo,
    updatedPr: DaemonSessionPrInfo,
  ) => void;
  onPrActionCompleted?: (
    action: SessionPrCompletedAction,
    context?: { prUrl: string; headSha?: string },
  ) => void;
}

const FEEDBACK_KEEPALIVE_MS = 4_000;

export interface SessionPrRowActionsSlots {
  /** Inline action buttons, status feedback, and portaled dialogs. */
  footer: React.ReactNode;
  /** True while any portaled dialog, in-flight update, or feedback keep-alive owned by this PR is active. */
  overlayOpen: boolean;
}

export function useSessionPrRowActions({
  sessionId,
  catalogPr,
  pr,
  attention,
  prActions,
  stackContext,
  onSendSyncFollowUp,
  readOnly = false,
  actionTabIndex,
  resetSignal = true,
  onPrUpdated,
  onPrActionCompleted,
}: SessionPrRowActionsProps): SessionPrRowActionsSlots {
  const { t } = useI18n();
  const conflictHintId = useId();
  const [confirmUpdateOpen, setConfirmUpdateOpen] = useState(false);
  const [dismissDialogOpen, setDismissDialogOpen] = useState(false);
  const [mergeDialogOpen, setMergeDialogOpen] = useState(false);
  const [retargetDialogOpen, setRetargetDialogOpen] = useState(false);
  const [updatingBranch, setUpdatingBranch] = useState(false);
  const [feedback, setFeedback] = useState<
    { kind: 'success' | 'error'; text: string } | undefined
  >();
  const [feedbackKeepAlive, setFeedbackKeepAlive] = useState(false);
  const genRef = useRef(0);
  const updatingBranchRef = useRef(false);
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
    clearFeedbackKeepAliveTimer();
    setConfirmUpdateOpen(false);
    setDismissDialogOpen(false);
    setMergeDialogOpen(false);
    setRetargetDialogOpen(false);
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
  const retargetActions = prActions?.retarget;
  const hasRetargetCapability =
    Boolean(retargetActions) || Boolean(sessionId && onSendSyncFollowUp);
  const isStackedForRetarget = Boolean(
    stackContext?.needsRetargetAfterUpstreamMerge ||
      stackContext?.isStackedTarget,
  );
  const showRetarget = isStackedForRetarget && hasRetargetCapability;
  const enabled =
    !readOnly &&
    (hasBranchUpdateAction ||
      hasDismissReviewAction ||
      hasMergeAction ||
      showRetarget) &&
    canPerformSessionPrActions(pr);
  const hasConflict = attention.hasConflict;
  const isMergeReady =
    attention.isMergeReady && !attention.isDraft && !hasConflict;
  const showMerge = hasMergeAction && !attention.isDraft;
  const showUpdateBranch = hasBranchUpdateAction;
  const hasChangesRequested =
    hasDismissReviewAction && attention.reviewDecision === 'changes_requested';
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
      onPrActionCompleted?.('update_branch', {
        prUrl: pr.url,
        ...(pr.activity?.headSha ? { headSha: pr.activity.headSha } : {}),
      });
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
    onPrActionCompleted,
    onPrUpdated,
    pr,
    prActions,
    showFeedback,
    t,
  ]);

  const requestUpdateBranch = useCallback(() => {
    if (updatingBranchRef.current || hasConflict) return;
    if (hasExistingApproval) {
      setConfirmUpdateOpen(true);
      return;
    }
    void runUpdateBranch();
  }, [hasConflict, hasExistingApproval, runUpdateBranch]);

  if (!enabled) {
    if (!feedback) {
      return { footer: null, overlayOpen: false };
    }
    // Preserve post-action feedback (e.g. "Pull request merged.") even after
    // the returned snapshot transitions the PR to a terminal state.
    return {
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

  // Keep the parent hover card alive while any portaled dialog is open, an
  // inline Update branch request is in flight, or result feedback is within its
  // keep-alive window so a pointer-leave during the request does not drop it.
  const overlayOpen =
    confirmUpdateOpen ||
    dismissDialogOpen ||
    mergeDialogOpen ||
    retargetDialogOpen ||
    updatingBranch ||
    feedbackKeepAlive;

  const updateBranchConflictHintId =
    showUpdateBranch && hasConflict ? conflictHintId : undefined;

  const footer = (
    <>
      {(showRetarget ||
        showMerge ||
        showUpdateBranch ||
        hasChangesRequested) && (
        <div
          className="flex flex-wrap items-center gap-1.5 pt-0.5"
          data-web-shell-session-pr-quick-actions={pr.number}
        >
          {showRetarget && (
            <Button
              type="button"
              variant={
                stackContext?.needsRetargetAfterUpstreamMerge
                  ? 'secondary'
                  : 'outline'
              }
              size="sm"
              tabIndex={actionTabIndex}
              disabled={updatingBranch}
              aria-label={t('sidebar.sessionPrRetargetFor', {
                number: pr.number,
              })}
              title={t('sidebar.sessionPrRetargetFor', { number: pr.number })}
              className="h-7 gap-1.5 px-2 text-xs max-md:min-h-11"
              data-web-shell-session-pr-retarget={pr.url}
              onClick={(event) => {
                event.stopPropagation();
                setRetargetDialogOpen(true);
              }}
            >
              <GitBranchIcon className="size-3.5" aria-hidden="true" />
              <span>{t('sidebar.sessionPrRetarget')}</span>
            </Button>
          )}
          {showMerge && (
            <Button
              type="button"
              variant={isMergeReady ? 'default' : 'outline'}
              size="sm"
              tabIndex={actionTabIndex}
              aria-label={t('sidebar.sessionPrMergeFor', {
                number: pr.number,
              })}
              title={
                isMergeReady
                  ? t('sidebar.sessionPrMergeFor', { number: pr.number })
                  : t('sidebar.sessionPrMergeMenu')
              }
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
          {showUpdateBranch && (
            <span
              className={
                hasConflict ? 'inline-flex cursor-not-allowed' : 'inline-flex'
              }
              title={
                hasConflict
                  ? t('sidebar.sessionPrUpdateBranchConflictHint')
                  : t('sidebar.sessionPrUpdateBranchFor', {
                      number: pr.number,
                    })
              }
              data-web-shell-session-pr-update-branch-wrapper={pr.url}
              onClick={(event) => event.stopPropagation()}
            >
              <Button
                type="button"
                variant={
                  attention.isBehind && !isMergeReady && !hasConflict
                    ? 'secondary'
                    : 'outline'
                }
                size="sm"
                tabIndex={actionTabIndex}
                disabled={updatingBranch || hasConflict}
                aria-busy={updatingBranch}
                aria-label={t('sidebar.sessionPrUpdateBranchFor', {
                  number: pr.number,
                })}
                aria-describedby={updateBranchConflictHintId}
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
            </span>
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

      {showUpdateBranch && hasConflict && (
        <p
          id={updateBranchConflictHintId}
          className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]"
          data-web-shell-session-pr-update-branch-conflict-hint={pr.url}
        >
          {t('sidebar.sessionPrUpdateBranchConflictHint')}
        </p>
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

      {prActions?.listBlockingReviews && prActions?.dismissReview && (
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
            onPrActionCompleted?.('dismiss_review', {
              prUrl: pr.url,
              ...(pr.activity?.headSha ? { headSha: pr.activity.headSha } : {}),
            });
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
          stackContext={stackContext}
          onOpenRetarget={
            showRetarget ? () => setRetargetDialogOpen(true) : undefined
          }
          onActionCompleted={({ action, pr: updatedPr }) => {
            if (updatedPr) {
              onPrUpdated(catalogPr, pr, updatedPr);
            }
            onPrActionCompleted?.(action, {
              prUrl: pr.url,
              ...(pr.activity?.headSha ? { headSha: pr.activity.headSha } : {}),
            });
            const baseText =
              action === 'merged'
                ? t('sidebar.sessionPrMergeSucceeded')
                : action === 'auto_merge_enabled'
                  ? t('sidebar.sessionPrAutoMergeEnabledSucceeded')
                  : t('sidebar.sessionPrAutoMergeDisabledSucceeded');
            const downstreamHint =
              action === 'merged' &&
              stackContext &&
              stackContext.downstreamOpenPrs.length > 0
                ? ` ${t('sidebar.sessionPrMergeDownstreamHint', {
                    prs: stackContext.downstreamOpenPrs
                      .map((item) => `#${item.prNumber}`)
                      .join(', '),
                  })}`
                : '';
            showFeedback({
              kind: 'success',
              text: `${baseText}${downstreamHint}`,
            });
          }}
        />
      )}

      {hasRetargetCapability && (
        <RetargetPrDialog
          open={retargetDialogOpen}
          onOpenChange={setRetargetDialogOpen}
          pr={pr}
          retargetActions={retargetActions}
          stackContext={stackContext}
          sessionId={sessionId}
          onSendSyncFollowUp={onSendSyncFollowUp}
          onRetargeted={({ mode, baseBranch, pr: updatedPr }) => {
            if (updatedPr) {
              onPrUpdated(catalogPr, pr, updatedPr);
            } else if (mode === 'direct' && baseBranch) {
              onPrUpdated(catalogPr, pr, { ...pr, baseRefName: baseBranch });
            }
            if (mode === 'direct') {
              onPrActionCompleted?.('retargeted', {
                prUrl: pr.url,
                ...(pr.activity?.headSha
                  ? { headSha: pr.activity.headSha }
                  : {}),
              });
            }
            showFeedback({
              kind: 'success',
              text:
                mode === 'session_sync'
                  ? t('sidebar.sessionPrRetargetSyncSent')
                  : t('sidebar.sessionPrRetargetSucceeded', {
                      branch: baseBranch ?? '',
                    }),
            });
          }}
        />
      )}
    </>
  );

  return { footer, overlayOpen };
}
