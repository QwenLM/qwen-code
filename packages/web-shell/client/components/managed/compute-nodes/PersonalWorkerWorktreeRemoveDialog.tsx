/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  AlertTriangleIcon,
  CheckIcon,
  GitBranchIcon,
  InfoIcon,
  RefreshCwIcon,
} from 'lucide-react';
import { useI18n } from '../../../i18n';
import {
  delegateOverlayEscape,
  isImeComposingEscape,
  isTopOverlay,
  useOverlayLayer,
} from '../../overlays/overlay-stack';
import { Alert, AlertDescription, AlertTitle } from '../../ui/alert';
import { Button } from '../../ui/button';
import { Checkbox } from '../../ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/dialog';
import { Label } from '../../ui/label';
import { Spinner } from '../../ui/spinner';
import {
  isWorkerGatewayClientError,
  type WorkerGatewayClient,
} from './worker-gateway-client';
import {
  extractWorktreeErrorDetails,
  isValidWorktreeBranchName,
  withWorktreeTimeout,
  type WorktreeBlockerInfo,
  type WorktreePreflightRemoveResult,
  type WorktreeRemoveResult,
} from './worker-worktree-client';
import {
  useWorkerWorkspaceMessages,
  worktreeFailureMessage,
} from './worker-workspace-messages';

export interface PersonalWorkerWorktreeRemoveDialogProps {
  readonly open: boolean;
  readonly workspaceId: string;
  readonly label: string;
  readonly canonicalRoot?: string;
  readonly preflightRemoveWorktree: WorkerGatewayClient['preflightRemoveWorktree'];
  readonly removeWorktree: WorkerGatewayClient['removeWorktree'];
  readonly onRemoved: (result: WorktreeRemoveResult) => void;
  readonly onUnbindOnly?: () => void;
  readonly onPartialFailureClose?: () => void;
  readonly onOpenChange: (open: boolean) => void;
  readonly returnFocusRef?: React.RefObject<HTMLElement | null>;
}

export const PersonalWorkerWorktreeRemoveDialog = React.forwardRef<
  HTMLDivElement,
  PersonalWorkerWorktreeRemoveDialogProps
>(function PersonalWorkerWorktreeRemoveDialog(
  {
    open,
    workspaceId,
    label,
    canonicalRoot,
    preflightRemoveWorktree,
    removeWorktree,
    onRemoved,
    onUnbindOnly,
    onPartialFailureClose,
    onOpenChange,
    returnFocusRef,
  },
  ref,
) {
  const { t } = useI18n();
  const copy = useWorkerWorkspaceMessages();

  const forceCheckboxId = useId();
  const deleteBranchCheckboxId = useId();
  const forceDeleteBranchCheckboxId = useId();

  const [preflightLoading, setPreflightLoading] = useState(false);
  const [preflight, setPreflight] =
    useState<WorktreePreflightRemoveResult | null>(null);
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [preflightNonce, setPreflightNonce] = useState(0);

  const [forceRemove, setForceRemove] = useState(false);
  const [expectedBranch, setExpectedBranch] = useState<string>();
  const [forceDeleteBranch, setForceDeleteBranch] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitTimedOut, setSubmitTimedOut] = useState(false);
  const [unboundId, setUnboundId] = useState<string>();
  const workspaceUnbound = unboundId === workspaceId;
  const [conflict, setConflict] =
    useState<ReturnType<typeof extractWorktreeErrorDetails>>();
  const [completedResult, setCompletedResult] =
    useState<WorktreeRemoveResult | null>(null);

  const submitControllerRef = useRef<AbortController | null>(null);
  const finalizedRef = useRef(false);
  const copyRef = useRef(copy);
  copyRef.current = copy;
  const completedResultRef = useRef<WorktreeRemoveResult | null>(null);
  completedResultRef.current = completedResult;
  const onRemovedRef = useRef(onRemoved);
  onRemovedRef.current = onRemoved;

  useEffect(
    () => () => {
      if (completedResultRef.current && !finalizedRef.current) {
        finalizedRef.current = true;
        onRemovedRef.current(completedResultRef.current);
      }
    },
    [],
  );

  const finalizeCompletedRemoval = useCallback(() => {
    if (!completedResult || finalizedRef.current) return;
    finalizedRef.current = true;
    onRemoved(completedResult);
    onOpenChange(false);
  }, [completedResult, onOpenChange, onRemoved]);

  const requestClose = useCallback(() => {
    if (submitting) return;
    if (completedResult) {
      finalizeCompletedRemoval();
      return;
    }
    if (workspaceUnbound) {
      onPartialFailureClose?.();
    }
    onOpenChange(false);
  }, [
    completedResult,
    finalizeCompletedRemoval,
    onOpenChange,
    onPartialFailureClose,
    workspaceUnbound,
    submitting,
  ]);

  const shellId = useOverlayLayer({
    active: open,
    band: 'modal',
    preserveImeEscape: true,
    onEscape: requestClose,
  });

  useEffect(() => {
    if (!open) {
      submitControllerRef.current?.abort();
      submitControllerRef.current = null;
      return;
    }
    const controller = new AbortController();
    finalizedRef.current = false;
    setPreflightLoading(true);
    setPreflight(null);
    setPreflightError(null);
    setUnsupported(false);
    setForceRemove(false);
    setExpectedBranch(undefined);
    setForceDeleteBranch(false);
    setSubmitError(null);
    setSubmitTimedOut(false);
    setConflict(undefined);
    setCompletedResult(null);

    void withWorktreeTimeout(controller.signal, (signal) =>
      preflightRemoveWorktree(workspaceId, signal),
    ).then(
      (result) => {
        if (controller.signal.aborted) return;
        if (result.workspaceUnbound === true) setUnboundId(workspaceId);
        setPreflight(result);
        setPreflightLoading(false);
      },
      (failure: unknown) => {
        if (controller.signal.aborted) return;
        setPreflightLoading(false);
        if (
          isWorkerGatewayClientError(failure) &&
          failure.details?.['workspaceUnbound'] === true
        )
          setUnboundId(workspaceId);
        if (
          isWorkerGatewayClientError(failure) &&
          (failure.status === 501 || failure.code === 'worktree_unsupported')
        ) {
          setUnsupported(true);
          return;
        }
        if ((failure as { name?: string })?.name === 'TimeoutError') {
          setPreflightError(copyRef.current.worktreeRequestTimedOut);
          return;
        }
        setPreflightError(
          isWorkerGatewayClientError(failure)
            ? worktreeFailureMessage(
                copyRef.current,
                failure.code,
                copyRef.current.removeWorktreePreflightFailed,
              )
            : copyRef.current.removeWorktreePreflightFailed,
        );
      },
    );

    return () => {
      controller.abort();
      submitControllerRef.current?.abort();
    };
  }, [open, workspaceId, preflightRemoveWorktree, preflightNonce]);

  const nonOverridableBlockers: readonly WorktreeBlockerInfo[] = preflight
    ? preflight.blockers.filter((blocker) => !blocker.overridable)
    : [];
  const overridableBlockers: readonly WorktreeBlockerInfo[] = preflight
    ? preflight.blockers.filter((blocker) => blocker.overridable)
    : [];
  const hasHardBlocker = Boolean(
    preflight &&
      (!preflight.isLinkedWorktree ||
        nonOverridableBlockers.length > 0 ||
        (!preflight.canRemove && !preflight.forceOverridable)),
  );
  const needsForce = Boolean(
    preflight &&
      !hasHardBlocker &&
      (!preflight.canRemove || overridableBlockers.length > 0),
  );
  const hardBlockerList: readonly WorktreeBlockerInfo[] =
    nonOverridableBlockers.length > 0
      ? nonOverridableBlockers
      : preflight && !preflight.isLinkedWorktree
        ? [
            {
              code: 'worktree_not_linked',
              overridable: false,
              message: 'Workspace is not a removable linked Git worktree.',
            },
          ]
        : hasHardBlocker
          ? [
              {
                code: 'worktree_remove_blocked',
                overridable: false,
                message: copy.removeWorktreeBlockedTitle,
              },
            ]
          : [];

  const scan = conflict ?? preflight;
  const keptBranchMessage = !preflight?.branch
    ? ''
    : completedResult?.branchDeleteReason === 'branch_not_merged'
      ? copy.removeWorktreeBranchNotMerged(preflight.branch)
      : completedResult?.branchDeleteReason === 'branch_is_default'
        ? copy.removeWorktreeBranchDefault(preflight.branch)
        : completedResult?.branchDeleteReason === 'branch_retention_unknown'
          ? copy.removeWorktreeBranchRetentionUnknown(preflight.branch)
          : copy.removeWorktreeBranchDeleteFailed(preflight.branch);
  const countsSummary =
    scan &&
    copy.removeWorktreeCountsSummary(
      scan.dirtyCount,
      scan.untrackedCount,
      scan.unpushedCount,
      scan.ignoredCount,
    );

  const deletableBranch =
    preflight?.supportsExpectedBranch === true &&
    !hasHardBlocker &&
    !preflight.alreadyRemoved &&
    preflight.branch &&
    isValidWorktreeBranchName(preflight.branch)
      ? preflight.branch
      : undefined;

  const canSubmit = Boolean(
    !preflightLoading &&
      !submitting &&
      !unsupported &&
      !preflightError &&
      !completedResult &&
      !conflict &&
      (expectedBranch === undefined || expectedBranch === deletableBranch) &&
      preflight &&
      !hasHardBlocker &&
      (!needsForce || forceRemove),
  );

  async function handleRemove() {
    if (!canSubmit || !preflight) return;
    setSubmitting(true);
    setSubmitError(null);
    setSubmitTimedOut(false);
    const controller = new AbortController();
    submitControllerRef.current = controller;
    try {
      if (expectedBranch) {
        const latest = await withWorktreeTimeout(controller.signal, (signal) =>
          preflightRemoveWorktree(workspaceId, signal),
        );
        if (controller.signal.aborted) return;
        if (latest.workspaceUnbound === true) setUnboundId(workspaceId);
        if (JSON.stringify(latest) !== JSON.stringify(preflight)) {
          setPreflight(latest);
          setForceRemove(false);
          setExpectedBranch(undefined);
          setForceDeleteBranch(false);
          setSubmitError(
            latest.supportsExpectedBranch === true
              ? copy.removeWorktreeChanged
              : copy.branchDeleteUnavailable,
          );
          return;
        }
      }
      const force = needsForce && forceRemove;
      const result = await withWorktreeTimeout(controller.signal, (signal) =>
        removeWorktree(
          workspaceId,
          expectedBranch
            ? { force, deleteBranch: true, expectedBranch, forceDeleteBranch }
            : { force },
          signal,
        ),
      );
      if (controller.signal.aborted) return;
      if (result.workspaceUnbound === true) setUnboundId(workspaceId);
      if (
        result.alreadyRemoved ||
        !result.worktreeRemoved ||
        (expectedBranch && !result.branchDeleted)
      ) {
        setCompletedResult(result);
        return;
      }
      finalizedRef.current = true;
      onRemoved(result);
      onOpenChange(false);
    } catch (failure: unknown) {
      if (controller.signal.aborted) return;
      if ((failure as { name?: string })?.name === 'TimeoutError') {
        setSubmitTimedOut(true);
        setConflict({});
        setForceRemove(false);
        setExpectedBranch(undefined);
        setForceDeleteBranch(false);
        setSubmitError(copy.worktreeRequestTimedOut);
        return;
      }
      const error = isWorkerGatewayClientError(failure) ? failure : undefined;
      const details = extractWorktreeErrorDetails(error?.details);
      if (details.workspaceUnbound === true) setUnboundId(workspaceId);
      setConflict(details);
      setForceRemove(false);
      setExpectedBranch(undefined);
      setForceDeleteBranch(false);
      setSubmitError(
        error?.code === 'worktree_branch_delete_unsupported'
          ? copy.branchDeleteUnavailable
          : error?.code === 'worktree_branch_changed'
            ? copy.removeWorktreeChanged
            : error?.status === 501 || error?.code === 'worktree_unsupported'
              ? copy.worktreeUnsupported
              : worktreeFailureMessage(
                  copy,
                  error?.code,
                  copy.removeWorktreeFailed,
                ),
      );
    } finally {
      if (submitControllerRef.current === controller) {
        submitControllerRef.current = null;
      }
      setSubmitting(false);
    }
  }

  const displayRoot = preflight?.canonicalRoot ?? canonicalRoot;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) requestClose();
      }}
    >
      <DialogContent
        ref={ref}
        className="grid-cols-1 [overflow-wrap:anywhere] sm:max-w-lg"
        showCloseButton={!submitting}
        onEscapeKeyDown={(event) => {
          if (event.defaultPrevented) return;
          if (isImeComposingEscape(event)) {
            event.preventDefault();
            return;
          }
          if (!isTopOverlay(shellId)) {
            delegateOverlayEscape(event);
            return;
          }
          event.preventDefault();
          requestClose();
        }}
        onPointerDownOutside={(event) => {
          if (submitting) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const target = returnFocusRef?.current;
          if (target && target.isConnected && !target.matches(':disabled')) {
            target.focus({ preventScroll: true });
          }
        }}
      >
        <DialogHeader>
          <DialogTitle className="pe-8">{copy.removeWorktreeTitle}</DialogTitle>
          <DialogDescription>
            {copy.removeWorktreeDescription}
          </DialogDescription>
        </DialogHeader>

        {workspaceUnbound && (
          <Alert>
            <InfoIcon aria-hidden="true" />
            <AlertTitle>{copy.removeWorktreeUnbound}</AlertTitle>
          </Alert>
        )}
        {completedResult &&
        (completedResult.alreadyRemoved || !completedResult.worktreeRemoved) ? (
          <Alert>
            <InfoIcon aria-hidden="true" />
            <AlertDescription>{copy.removeWorktreeAbsent}</AlertDescription>
          </Alert>
        ) : completedResult && preflight?.branch ? (
          <Alert variant="success">
            <CheckIcon aria-hidden="true" />
            <AlertTitle>{copy.removeWorktreeBranchKeptTitle}</AlertTitle>
            <AlertDescription>{keptBranchMessage}</AlertDescription>
          </Alert>
        ) : preflightLoading ? (
          <div
            role="status"
            className="flex items-center gap-2 py-4 text-sm text-muted-foreground"
          >
            <Spinner className="size-4 shrink-0" />
            <span>{copy.removeWorktreePreflightLoading}</span>
          </div>
        ) : unsupported ? (
          <Alert>
            <AlertTriangleIcon aria-hidden="true" />
            <AlertDescription>{copy.worktreeUnsupported}</AlertDescription>
          </Alert>
        ) : preflightError ? (
          <Alert variant="destructive">
            <AlertTriangleIcon aria-hidden="true" />
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>{preflightError}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setPreflightNonce((value) => value + 1)}
              >
                <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                {t('common.retry')}
              </Button>
            </AlertDescription>
          </Alert>
        ) : preflight ? (
          <div className="grid gap-3.5">
            {preflight.alreadyRemoved && !conflict && (
              <p className="text-sm font-medium text-foreground">{label}</p>
            )}
            {!preflight.alreadyRemoved && (
              <div className="grid gap-1.5 rounded-lg border bg-muted/40 px-3 py-2 text-xs">
                <div className="font-medium text-foreground">{label}</div>
                {displayRoot && (
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="text-muted-foreground">
                      {copy.removeWorktreePathLabel}
                    </span>
                    <span
                      dir="ltr"
                      className="font-mono text-foreground [overflow-wrap:anywhere] select-text"
                    >
                      {displayRoot}
                    </span>
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="text-muted-foreground">
                    {copy.removeWorktreeBranchLabel}
                  </span>
                  <span className="inline-flex items-center gap-1 font-mono text-foreground">
                    <GitBranchIcon
                      size={12}
                      className="shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <bdi>{preflight.branch ?? t('git.detached')}</bdi>
                  </span>
                </div>
              </div>
            )}

            {(!preflight.alreadyRemoved || conflict) && (
              <div className="grid gap-1 text-sm tabular-nums">
                <p>{countsSummary}</p>
                {scan?.scanComplete !== true && !submitTimedOut && (
                  <p className="font-medium text-destructive">
                    {scan?.scanComplete === false
                      ? copy.removeWorktreeScanIncomplete
                      : copy.removeWorktreeScanUnknown}
                  </p>
                )}
              </div>
            )}

            {!conflict && submitError && (
              <Alert variant="destructive">
                <AlertDescription>{submitError}</AlertDescription>
              </Alert>
            )}
            {conflict ? (
              <Alert variant="destructive">
                <AlertTriangleIcon aria-hidden="true" />
                <AlertDescription>
                  {conflict.blockers?.map((item) => (
                    <p key={item.code}>
                      {copy.worktreeBlockerMessage(item.code, item.message)}
                    </p>
                  )) ?? submitError}
                </AlertDescription>
              </Alert>
            ) : hasHardBlocker ? (
              <Alert variant="destructive">
                <AlertTriangleIcon aria-hidden="true" />
                <AlertTitle>{copy.removeWorktreeBlockedTitle}</AlertTitle>
                <AlertDescription>
                  <ul className="mt-1 list-disc space-y-1 ps-4">
                    {hardBlockerList.map((blocker) => (
                      <li key={blocker.code}>
                        {copy.worktreeBlockerMessage(
                          blocker.code,
                          blocker.message,
                        )}
                      </li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            ) : needsForce ? (
              <div className="grid gap-3">
                <Alert variant="destructive">
                  <AlertTriangleIcon aria-hidden="true" />
                  <AlertTitle>
                    {copy.removeWorktreeForceWarningTitle}
                  </AlertTitle>
                  <AlertDescription className="grid gap-1.5">
                    {overridableBlockers.length > 0 && (
                      <ul className="list-disc space-y-1 ps-4">
                        {overridableBlockers.map((blocker) => (
                          <li key={blocker.code}>
                            {copy.worktreeBlockerMessage(
                              blocker.code,
                              blocker.message,
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </AlertDescription>
                </Alert>

                <div className="flex items-start gap-2.5 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2.5">
                  <Checkbox
                    id={forceCheckboxId}
                    checked={forceRemove}
                    disabled={submitting}
                    onCheckedChange={(checked) => {
                      setForceRemove(checked === true);
                      setSubmitError(null);
                    }}
                    className="mt-0.5"
                  />
                  <Label
                    htmlFor={forceCheckboxId}
                    className="leading-snug font-normal text-foreground"
                  >
                    {copy.removeWorktreeForceConfirm}
                  </Label>
                </div>
              </div>
            ) : preflight.alreadyRemoved ||
              (preflight.scanComplete === true &&
                preflight.ignoredCount === 0 &&
                preflight.dirtyCount === 0 &&
                preflight.untrackedCount === 0 &&
                preflight.unpushedCount === 0) ? (
              <Alert>
                <InfoIcon aria-hidden="true" />
                <AlertDescription>
                  {preflight.alreadyRemoved
                    ? copy.removeWorktreeAlreadyRemovedNotice
                    : copy.removeWorktreeCleanNotice}
                </AlertDescription>
              </Alert>
            ) : null}

            {!conflict &&
              !submitError &&
              !hasHardBlocker &&
              !preflight.alreadyRemoved &&
              preflight.branch &&
              !deletableBranch && (
                <p className="text-sm text-muted-foreground">
                  {copy.branchDeleteUnavailable}
                </p>
              )}
            {!conflict && deletableBranch && (
              <div className="grid gap-2.5 rounded-lg border px-3 py-2.5">
                <div className="flex items-start gap-2.5">
                  <Checkbox
                    id={deleteBranchCheckboxId}
                    checked={expectedBranch === deletableBranch}
                    disabled={submitting}
                    onCheckedChange={(checked) => {
                      const next = checked === true;
                      setExpectedBranch(next ? deletableBranch : undefined);
                      if (!next) setForceDeleteBranch(false);
                    }}
                    className="mt-0.5"
                  />
                  <Label
                    htmlFor={deleteBranchCheckboxId}
                    className="leading-snug font-normal text-foreground [overflow-wrap:anywhere]"
                  >
                    {copy.removeWorktreeDeleteBranchLabel(deletableBranch)}
                  </Label>
                </div>

                {expectedBranch && (
                  <div className="flex items-start gap-2.5 ps-6">
                    <Checkbox
                      id={forceDeleteBranchCheckboxId}
                      checked={forceDeleteBranch}
                      disabled={submitting}
                      onCheckedChange={(checked) =>
                        setForceDeleteBranch(checked === true)
                      }
                      className="mt-0.5"
                    />
                    <Label
                      htmlFor={forceDeleteBranchCheckboxId}
                      className="leading-snug font-normal text-destructive [overflow-wrap:anywhere]"
                    >
                      {copy.removeWorktreeForceDeleteBranchLabel(
                        expectedBranch,
                      )}
                    </Label>
                  </div>
                )}
              </div>
            )}
          </div>
        ) : null}

        <DialogFooter className="sm:flex-wrap [&_button]:h-auto [&_button]:min-h-8 [&_button]:whitespace-normal">
          {completedResult ? (
            <Button type="button" onClick={finalizeCompletedRemoval}>
              {copy.removeWorktreeClose}
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={submitting}
                onClick={requestClose}
              >
                {workspaceUnbound ? copy.removeWorktreeClose : copy.cancel}
              </Button>
              {(conflict || hasHardBlocker || needsForce || workspaceUnbound) &&
                preflight && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={submitting}
                    onClick={() => setPreflightNonce((value) => value + 1)}
                  >
                    {copy.removeWorktreeRecheck}
                  </Button>
                )}
              {(hasHardBlocker || unsupported) &&
                !workspaceUnbound &&
                onUnbindOnly && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={submitting}
                    onClick={() => {
                      onUnbindOnly();
                    }}
                  >
                    {copy.removeWorktreeUnbindOnly}
                  </Button>
                )}
              <Button
                type="button"
                variant="destructive"
                disabled={!canSubmit}
                onClick={() => {
                  void handleRemove();
                }}
              >
                {submitting ? (
                  <>
                    <Spinner className="size-3.5" />
                    {copy.removeWorktreeRemoving}
                  </>
                ) : preflight?.alreadyRemoved ? (
                  copy.removeWorktreePruneSubmit
                ) : needsForce ? (
                  copy.removeWorktreeForceSubmit
                ) : (
                  copy.removeWorktreeSubmit
                )}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
});
