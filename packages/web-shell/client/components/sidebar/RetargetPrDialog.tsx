/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonSessionPrInfo,
  DaemonSessionPrRetargetInfo,
} from '@qwen-code/sdk/daemon';
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  GitBranchIcon,
  RefreshCwIcon,
  SendIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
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
import {
  extractPrActionErrorMessage,
  type SessionPrRetargetHandlers,
} from './session-pr-actions';
import {
  buildManualRetargetSyncPrompt,
  isStackSyncDeliveryUncertainError,
  isValidTargetBranchName,
  normalizedStackBranch,
  type SessionPrStackRetargetContext,
  type StackSyncFollowUpHandler,
} from './session-pr-stack-context';

export interface RetargetPrDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pr: DaemonSessionPrInfo;
  retargetActions?: SessionPrRetargetHandlers;
  stackContext?: SessionPrStackRetargetContext;
  sessionId?: string;
  sessionWorkspaceCwd?: string;
  onSendSyncFollowUp?: StackSyncFollowUpHandler;
  onRetargeted: (outcome: {
    mode: 'direct' | 'session_sync';
    baseBranch?: string;
    pr?: DaemonSessionPrInfo;
  }) => void;
}

type RetargetMode = 'sync' | 'direct';

function isBaseMismatchError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const body = (error as { body?: unknown }).body;
  if (!body || typeof body !== 'object') return false;
  return (body as { code?: unknown }).code === 'pr_base_mismatch';
}

export function RetargetPrDialog({
  open,
  onOpenChange,
  pr,
  retargetActions,
  stackContext: stackContextProp,
  sessionId,
  sessionWorkspaceCwd,
  onSendSyncFollowUp,
  onRetargeted,
}: RetargetPrDialogProps) {
  const { t } = useI18n();
  const canSessionSync = Boolean(sessionId && onSendSyncFollowUp);
  const canDirectApi = Boolean(retargetActions);

  const initialMode = useCallback((): RetargetMode => {
    if (!canDirectApi && canSessionSync) return 'sync';
    if (canSessionSync && stackContextProp?.needsRetargetAfterUpstreamMerge) {
      return 'sync';
    }
    return 'direct';
  }, [
    canDirectApi,
    canSessionSync,
    stackContextProp?.needsRetargetAfterUpstreamMerge,
  ]);

  const [mode, setMode] = useState<RetargetMode>(initialMode);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<{ detail?: string }>();
  const [data, setData] = useState<DaemonSessionPrRetargetInfo>();
  const [selectedBranch, setSelectedBranch] = useState<string>();
  const [useCustomBranch, setUseCustomBranch] = useState(false);
  const [customBranch, setCustomBranch] = useState('');
  const [busyAction, setBusyAction] = useState<'direct' | 'sync' | null>(null);
  const [submitError, setSubmitError] = useState<string>();
  const [baseMismatch, setBaseMismatch] = useState(false);
  const [syncDeliveryUnknown, setSyncDeliveryUnknown] = useState(false);

  const requestGenRef = useRef(0);
  const actionGenRef = useRef(0);
  const userPickedModeRef = useRef(false);
  const userPickedSelectionRef = useRef(false);
  const autoSelectionRef = useRef<string | undefined>(undefined);
  const previousRecommendedRef = useRef<string | undefined>(undefined);
  const retargetActionsRef = useRef(retargetActions);
  retargetActionsRef.current = retargetActions;
  const prRef = useRef(pr);
  prRef.current = pr;
  const canDirectApiRef = useRef(canDirectApi);
  canDirectApiRef.current = canDirectApi;
  const initialModeRef = useRef(initialMode);
  initialModeRef.current = initialMode;
  const hasConcreteStackTarget = Boolean(
    stackContextProp?.needsRetargetAfterUpstreamMerge ||
      stackContextProp?.targetsOpenUpstreamPr ||
      stackContextProp?.upstreamPr,
  );
  const hadStackedTargetRef = useRef(hasConcreteStackTarget);
  if (hasConcreteStackTarget) {
    hadStackedTargetRef.current = true;
  }

  const candidateBranches = useMemo(() => {
    const currentBase = data?.baseRefName ?? pr.baseRefName;
    const sameRepoHead =
      data?.isCrossRepository === false
        ? (data.headRefName ?? pr.headRefName)
        : undefined;
    const ordered: string[] = [];
    const seen = new Set<string>();
    const add = (branch: string | undefined) => {
      if (!branch || !isValidTargetBranchName(branch)) return;
      const trimmed = branch.trim();
      if (seen.has(trimmed)) return;
      if (trimmed === currentBase) return;
      if (sameRepoHead && trimmed === sameRepoHead) return;
      seen.add(trimmed);
      ordered.push(trimmed);
    };
    add(stackContextProp?.recommendedBaseBranch);
    add(data?.defaultBranch);
    for (const branch of data?.branches ?? []) {
      add(branch);
    }
    return ordered;
  }, [
    data?.baseRefName,
    data?.branches,
    data?.defaultBranch,
    data?.headRefName,
    data?.isCrossRepository,
    pr.baseRefName,
    pr.headRefName,
    stackContextProp?.recommendedBaseBranch,
  ]);

  const loadRetargetInfo = useCallback(async (keepSelection = false) => {
    const actions = retargetActionsRef.current;
    if (!actions) return;
    const generation = ++requestGenRef.current;
    setLoading(true);
    setLoadError(undefined);
    setSubmitError(undefined);
    try {
      const result = await actions.getRetargetInfo(prRef.current);
      if (requestGenRef.current !== generation) return;
      if (
        result.state === 'open' &&
        (!result.baseRefName || !isValidTargetBranchName(result.baseRefName))
      ) {
        setData(undefined);
        setLoadError({});
        return;
      }
      setBaseMismatch(false);
      setData(result);
      if (keepSelection) return;
      userPickedSelectionRef.current = false;
      autoSelectionRef.current = undefined;
      setSelectedBranch(undefined);
      setUseCustomBranch(false);
    } catch (error) {
      if (requestGenRef.current !== generation) return;
      setData(undefined);
      setLoadError({ detail: extractPrActionErrorMessage(error) });
    } finally {
      if (requestGenRef.current === generation) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open) {
      requestGenRef.current += 1;
      hadStackedTargetRef.current = false;
      userPickedModeRef.current = false;
      userPickedSelectionRef.current = false;
      autoSelectionRef.current = undefined;
      previousRecommendedRef.current = undefined;
      actionGenRef.current += 1;
      setData(undefined);
      setLoading(false);
      setLoadError(undefined);
      setSubmitError(undefined);
      setBaseMismatch(false);
      setSyncDeliveryUnknown(false);
      setBusyAction(null);
      setSelectedBranch('');
      setCustomBranch('');
      setUseCustomBranch(false);
      return undefined;
    }
    actionGenRef.current += 1;
    userPickedModeRef.current = false;
    userPickedSelectionRef.current = false;
    autoSelectionRef.current = undefined;
    previousRecommendedRef.current = undefined;
    setMode(initialModeRef.current());
    setData(undefined);
    setSelectedBranch('');
    setCustomBranch('');
    setUseCustomBranch(false);
    setSubmitError(undefined);
    setBaseMismatch(false);
    setSyncDeliveryUnknown(false);
    if (canDirectApiRef.current) {
      void loadRetargetInfo();
    }
    return () => {
      requestGenRef.current += 1;
      actionGenRef.current += 1;
    };
  }, [open, pr.number, pr.url, loadRetargetInfo]);

  useEffect(() => {
    if (
      open &&
      !userPickedModeRef.current &&
      canSessionSync &&
      stackContextProp?.needsRetargetAfterUpstreamMerge
    ) {
      setMode('sync');
    }
  }, [open, canSessionSync, stackContextProp?.needsRetargetAfterUpstreamMerge]);

  const base = canDirectApi ? data?.baseRefName : pr.baseRefName;
  const currentBase = base && isValidTargetBranchName(base) ? base : undefined;
  const head = data?.headRefName ?? pr.headRefName;
  const currentHead = head && isValidTargetBranchName(head) ? head : undefined;
  const stackContext = useMemo(() => {
    if (!stackContextProp) return undefined;
    const defaultBranch = normalizedStackBranch(data?.defaultBranch);
    if (
      defaultBranch &&
      (normalizedStackBranch(currentBase) === defaultBranch ||
        normalizedStackBranch(stackContextProp.upstreamPr?.headRefName) ===
          defaultBranch)
    ) {
      return undefined;
    }
    return stackContextProp;
  }, [currentBase, data?.defaultBranch, stackContextProp]);
  // The live read also resolves the parent's recommendation. Follow a newly
  // arrived recommendation until the user picks a branch themselves.
  useEffect(() => {
    if (!data || selectedBranch !== undefined) return;
    const initial = candidateBranches[0] ?? '';
    autoSelectionRef.current = initial;
    setSelectedBranch(initial);
    setUseCustomBranch(candidateBranches.length === 0);
  }, [data, selectedBranch, candidateBranches]);
  const recommendedBaseBranch = stackContextProp?.recommendedBaseBranch;
  useEffect(() => {
    const previous = previousRecommendedRef.current;
    previousRecommendedRef.current = recommendedBaseBranch;
    if (!data || userPickedSelectionRef.current) return;
    if (!recommendedBaseBranch || recommendedBaseBranch === previous) return;
    if (!candidateBranches.includes(recommendedBaseBranch)) return;
    if (
      selectedBranch === autoSelectionRef.current ||
      selectedBranch === data.defaultBranch ||
      (useCustomBranch && candidateBranches.length > 0)
    ) {
      autoSelectionRef.current = recommendedBaseBranch;
      setSelectedBranch(recommendedBaseBranch);
      setUseCustomBranch(false);
    }
  }, [
    candidateBranches,
    data,
    recommendedBaseBranch,
    selectedBranch,
    useCustomBranch,
  ]);
  const showCustomBranch = useCustomBranch || candidateBranches.length === 0;
  const targetBranch = showCustomBranch
    ? customBranch.trim()
    : selectedBranch && candidateBranches.includes(selectedBranch)
      ? selectedBranch
      : '';

  const targetBranchValid =
    isValidTargetBranchName(showCustomBranch ? customBranch : targetBranch) &&
    targetBranch !== currentBase &&
    !(data?.isCrossRepository === false && targetBranch === currentHead);

  const isTerminalPr = Boolean(data && data.state !== 'open');

  // The sync target never inherits the direct-mode dropdown choice: it comes
  // from the known upstream PR relationship (even when the branch list is
  // truncated) so a live base change cannot redirect the prompt elsewhere.
  const syncTargetBranch = useMemo(() => {
    const branch = stackContext?.recommendedBaseBranch;
    return branch && isValidTargetBranchName(branch)
      ? branch.trim()
      : undefined;
  }, [stackContext?.recommendedBaseBranch]);

  const liveBaseKey = normalizedStackBranch(currentBase);
  const upstreamHeadKey = normalizedStackBranch(
    stackContextProp?.upstreamPr?.headRefName,
  );
  const syncNoLongerNeeded =
    data !== undefined &&
    stackContextProp?.isStackedTarget === true &&
    upstreamHeadKey !== undefined &&
    liveBaseKey !== undefined &&
    liveBaseKey !== upstreamHeadKey;

  const syncApplicable = stackContext?.needsRetargetAfterUpstreamMerge === true;
  const stackDiscoveryFailed =
    hadStackedTargetRef.current && !hasConcreteStackTarget;
  const syncTargetMissing =
    stackDiscoveryFailed ||
    (syncApplicable && (!stackContext.upstreamPr || !syncTargetBranch));
  const syncReady =
    canSessionSync &&
    !baseMismatch &&
    !loading &&
    !loadError &&
    !isTerminalPr &&
    !syncNoLongerNeeded &&
    (!canDirectApi || data !== undefined);
  const canSubmitSync =
    syncReady && syncApplicable && !syncTargetMissing && !syncDeliveryUnknown;

  const canSubmitDirect =
    canDirectApi &&
    !baseMismatch &&
    busyAction === null &&
    !loading &&
    !loadError &&
    !isTerminalPr &&
    data?.state === 'open' &&
    data.viewerCanUpdate !== false &&
    Boolean(currentBase) &&
    targetBranchValid;

  const syncPrompt = useMemo(() => {
    if (syncTargetMissing || !syncApplicable) return undefined;
    if (
      stackContext?.syncFollowUpPrompt &&
      syncTargetBranch === stackContext.recommendedBaseBranch
    ) {
      return stackContext.syncFollowUpPrompt;
    }
    return buildManualRetargetSyncPrompt(
      pr,
      syncTargetBranch,
      stackContext?.needsRetargetAfterUpstreamMerge
        ? stackContext.upstreamPr?.number
        : undefined,
    );
  }, [syncApplicable, syncTargetMissing, syncTargetBranch, pr, stackContext]);

  const handleDirectSubmit = async () => {
    if (!canSubmitDirect || !retargetActions || !currentBase) return;
    const generation = actionGenRef.current;
    setBusyAction('direct');
    setSubmitError(undefined);
    try {
      const result = await retargetActions.retarget(pr, {
        baseBranch: targetBranch,
        expectedBaseRefName: currentBase,
      });
      if (actionGenRef.current !== generation) return;
      onRetargeted({
        mode: 'direct',
        baseBranch: result.baseRefName,
        pr: result.pr,
      });
      onOpenChange(false);
    } catch (error) {
      if (actionGenRef.current !== generation) return;
      if (isBaseMismatchError(error)) {
        setBaseMismatch(true);
      } else {
        setSubmitError(
          `${t('sidebar.sessionPrRetargetFailed')} ${extractPrActionErrorMessage(error)}`,
        );
      }
    } finally {
      if (actionGenRef.current === generation) {
        setBusyAction(null);
      }
    }
  };

  const handleSyncSubmit = async () => {
    if (
      !syncPrompt ||
      !sessionId ||
      !onSendSyncFollowUp ||
      busyAction ||
      !canSubmitSync
    ) {
      return;
    }
    const generation = actionGenRef.current;
    setBusyAction('sync');
    setSubmitError(undefined);
    setSyncDeliveryUnknown(false);
    try {
      await onSendSyncFollowUp(sessionId, syncPrompt, sessionWorkspaceCwd);
      if (actionGenRef.current !== generation) return;
      onRetargeted({
        mode: 'session_sync',
        baseBranch: syncTargetBranch,
      });
      onOpenChange(false);
    } catch (error) {
      if (actionGenRef.current !== generation) return;
      if (isStackSyncDeliveryUncertainError(error)) {
        setSyncDeliveryUnknown(true);
        setSubmitError(t('sidebar.stackSync.deliveryUncertain'));
      } else {
        setSubmitError(
          `${t('sidebar.sessionPrRetargetSyncFailed')} ${extractPrActionErrorMessage(error)}`,
        );
      }
    } finally {
      if (actionGenRef.current === generation) {
        setBusyAction(null);
      }
    }
  };

  const refSummary =
    currentHead && currentBase
      ? `${currentHead} → ${currentBase}`
      : currentBase
        ? `→ ${currentBase}`
        : undefined;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busyAction !== null) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        className="z-[calc(var(--web-shell-popover-z-index,1000)+1)] flex max-h-[calc(85dvh_-_var(--web-shell-visual-viewport-inset-bottom,0px))] flex-col overflow-hidden sm:max-w-lg"
        overlayProps={{
          className: 'z-[calc(var(--web-shell-popover-z-index,1000)+1)]',
        }}
        data-web-shell-retarget-pr-dialog={pr.number}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex items-center gap-2">
            <GitBranchIcon className="size-4 shrink-0" aria-hidden="true" />
            <span>
              {t('sidebar.sessionPrRetargetTitle', { number: pr.number })}
            </span>
          </DialogTitle>
          <DialogDescription>
            {t('sidebar.sessionPrRetargetDesc')}
            {data?.viewerLogin ? (
              <span className="mt-1 block text-xs text-muted-foreground">
                {t('sidebar.sessionPrDismissReviewActor', {
                  login: data.viewerLogin,
                })}
              </span>
            ) : null}
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5">
          {(data?.title || refSummary) && (
            <div
              className="flex flex-col gap-1 rounded-lg border border-border/70 bg-muted/30 p-3 text-xs"
              data-web-shell-retarget-pr-summary=""
            >
              {data?.title && (
                <div className="font-medium text-foreground [overflow-wrap:anywhere]">
                  {data.title}
                </div>
              )}
              {refSummary && (
                <div className="font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                  {refSummary}
                </div>
              )}
            </div>
          )}

          {isTerminalPr && (
            <div
              className="rounded-lg border border-border/60 bg-muted/40 p-3 text-xs text-muted-foreground"
              data-web-shell-retarget-terminal=""
            >
              {t('sidebar.sessionPrRetargetTerminal')}
            </div>
          )}

          {!isTerminalPr &&
            !syncNoLongerNeeded &&
            stackContext?.needsRetargetAfterUpstreamMerge &&
            stackContext.upstreamPr &&
            currentBase && (
              <div
                className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-300"
                data-web-shell-retarget-upstream-merged-banner=""
              >
                {t('sidebar.sessionPrStackUpstreamMergedHint', {
                  number: stackContext.upstreamPr.number,
                  base: currentBase,
                })}
              </div>
            )}

          {mode === 'sync' && syncReady && syncTargetMissing && (
            <div
              role="alert"
              className="rounded-lg border border-border/60 bg-muted/40 p-2.5 text-xs text-muted-foreground [overflow-wrap:anywhere]"
              data-web-shell-retarget-sync-target-missing=""
            >
              {t('sidebar.sessionPrRetargetSyncTargetMissing')}
            </div>
          )}

          {canSessionSync && canDirectApi && (
            <fieldset
              className="flex flex-col gap-2"
              data-web-shell-retarget-mode-picker=""
            >
              <legend className="mb-1 text-xs font-medium text-foreground">
                {t('sidebar.sessionPrRetargetModeLabel')}
              </legend>
              <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-border/70 p-2.5 text-xs hover:bg-muted/40">
                <input
                  type="radio"
                  name={`retarget-mode-${pr.number}`}
                  value="sync"
                  checked={mode === 'sync'}
                  disabled={busyAction !== null}
                  onClick={() => {
                    userPickedModeRef.current = true;
                  }}
                  onChange={() => {
                    userPickedModeRef.current = true;
                    setMode('sync');
                    setSubmitError(undefined);
                  }}
                  className="mt-0.5"
                  data-web-shell-retarget-mode="sync"
                />
                <span className="flex flex-col gap-0.5">
                  <span className="font-medium text-foreground">
                    {t('sidebar.sessionPrRetargetModeSync')}
                  </span>
                  <span className="text-muted-foreground">
                    {t('sidebar.sessionPrRetargetModeSyncDesc')}
                  </span>
                </span>
              </label>
              <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-border/70 p-2.5 text-xs hover:bg-muted/40">
                <input
                  type="radio"
                  name={`retarget-mode-${pr.number}`}
                  value="direct"
                  checked={mode === 'direct'}
                  disabled={busyAction !== null}
                  onClick={() => {
                    userPickedModeRef.current = true;
                  }}
                  onChange={() => {
                    userPickedModeRef.current = true;
                    setMode('direct');
                    setSubmitError(undefined);
                  }}
                  className="mt-0.5"
                  data-web-shell-retarget-mode="direct"
                />
                <span className="flex flex-col gap-0.5">
                  <span className="font-medium text-foreground">
                    {t('sidebar.sessionPrRetargetModeDirect')}
                  </span>
                  <span className="text-muted-foreground">
                    {t('sidebar.sessionPrRetargetModeDirectDesc')}
                  </span>
                </span>
              </label>
            </fieldset>
          )}

          {!canDirectApi && canSessionSync && (
            <div
              className="rounded-lg border border-border/60 bg-muted/40 p-2.5 text-xs text-muted-foreground"
              data-web-shell-retarget-direct-unavailable=""
            >
              {t('sidebar.sessionPrRetargetSyncUnavailable')}
            </div>
          )}

          {mode === 'sync' && canSessionSync && (
            <div
              className="flex flex-col gap-2"
              data-web-shell-retarget-sync-panel=""
            >
              {canDirectApi && loading && (
                <div
                  className="flex items-center gap-2 py-3 text-xs text-muted-foreground"
                  data-web-shell-retarget-loading=""
                >
                  <Spinner className="size-4" />
                  <span>{t('sidebar.sessionPrRetargetLoading')}</span>
                </div>
              )}

              {canDirectApi && !loading && loadError && (
                <div
                  role="alert"
                  className="flex flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive"
                  data-web-shell-retarget-load-error=""
                >
                  <div className="flex items-start gap-1.5 [overflow-wrap:anywhere]">
                    <AlertCircleIcon
                      className="mt-0.5 size-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span>
                      {t('sidebar.sessionPrRetargetLoadFailed')}{' '}
                      {loadError.detail}
                    </span>
                  </div>
                  <div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="max-md:min-h-11"
                      onClick={() => void loadRetargetInfo(baseMismatch)}
                    >
                      <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                      {t('sidebar.sessionPrMergeRetry')}
                    </Button>
                  </div>
                </div>
              )}

              {canDirectApi && !loading && !loadError && syncNoLongerNeeded && (
                <div
                  className="rounded-lg border border-border/60 bg-muted/40 p-2.5 text-xs text-muted-foreground [overflow-wrap:anywhere]"
                  data-web-shell-retarget-sync-not-needed=""
                >
                  {t('sidebar.sessionPrRetargetSyncNotNeeded', {
                    base: currentBase ?? '',
                  })}
                </div>
              )}

              {canSubmitSync && (
                <>
                  <div className="text-xs font-medium text-foreground">
                    {t('sidebar.sessionPrRetargetSyncPromptPreview')}
                  </div>
                  <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded-lg border border-border/70 bg-muted/30 p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
                    {syncPrompt}
                  </pre>
                </>
              )}
            </div>
          )}

          {mode === 'direct' && canDirectApi && (
            <div
              className="flex flex-col gap-3"
              data-web-shell-retarget-direct-panel=""
            >
              <div
                className="flex items-start gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-300"
                data-web-shell-retarget-direct-warning=""
              >
                <AlertTriangleIcon
                  className="mt-0.5 size-3.5 shrink-0"
                  aria-hidden="true"
                />
                <span>{t('sidebar.sessionPrRetargetDirectWarning')}</span>
              </div>

              {loading && (
                <div
                  className="flex items-center gap-2 py-3 text-xs text-muted-foreground"
                  data-web-shell-retarget-loading=""
                >
                  <Spinner className="size-4" />
                  <span>{t('sidebar.sessionPrRetargetLoading')}</span>
                </div>
              )}

              {!loading && loadError && (
                <div
                  role="alert"
                  className="flex flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive"
                  data-web-shell-retarget-load-error=""
                >
                  <div className="flex items-start gap-1.5 [overflow-wrap:anywhere]">
                    <AlertCircleIcon
                      className="mt-0.5 size-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span>
                      {t('sidebar.sessionPrRetargetLoadFailed')}{' '}
                      {loadError.detail}
                    </span>
                  </div>
                  <div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="max-md:min-h-11"
                      onClick={() => void loadRetargetInfo(baseMismatch)}
                    >
                      <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                      {t('sidebar.sessionPrMergeRetry')}
                    </Button>
                  </div>
                </div>
              )}

              {!loading && !loadError && data?.state === 'open' && (
                <>
                  {data.viewerCanUpdate === false && (
                    <div
                      role="alert"
                      className="rounded-lg border border-destructive/40 bg-destructive/5 p-2.5 text-xs text-destructive"
                      data-web-shell-retarget-no-permission=""
                    >
                      {t('sidebar.sessionPrRetargetNoPermission')}
                    </div>
                  )}

                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor={`retarget-branch-select-${pr.number}`}
                        className="text-xs font-medium text-foreground"
                      >
                        {t('sidebar.sessionPrRetargetBranchLabel')}
                      </label>
                      {candidateBranches.length > 0 && (
                        <Button
                          type="button"
                          variant="link"
                          size="sm"
                          className="h-auto max-md:min-h-11 px-0 text-xs"
                          data-web-shell-retarget-custom-toggle=""
                          aria-expanded={useCustomBranch}
                          disabled={busyAction !== null}
                          onClick={() => {
                            userPickedModeRef.current = true;
                            userPickedSelectionRef.current = true;
                            setUseCustomBranch((prev) => !prev);
                            setSubmitError(undefined);
                          }}
                        >
                          {t('sidebar.sessionPrRetargetCustomToggle')}
                        </Button>
                      )}
                    </div>

                    {!showCustomBranch ? (
                      <select
                        id={`retarget-branch-select-${pr.number}`}
                        value={targetBranch}
                        disabled={
                          busyAction !== null || data.viewerCanUpdate === false
                        }
                        onPointerDown={() => {
                          userPickedModeRef.current = true;
                          userPickedSelectionRef.current = true;
                        }}
                        onKeyDown={(event) => {
                          if (
                            ![
                              'ArrowUp',
                              'ArrowDown',
                              'Home',
                              'End',
                              'PageUp',
                              'PageDown',
                              'Enter',
                              ' ',
                            ].includes(event.key)
                          ) {
                            return;
                          }
                          userPickedModeRef.current = true;
                          userPickedSelectionRef.current = true;
                        }}
                        onChange={(event) => {
                          userPickedModeRef.current = true;
                          userPickedSelectionRef.current = true;
                          setSelectedBranch(event.target.value);
                          setSubmitError(undefined);
                        }}
                        className="h-9 rounded-md border border-input bg-background px-2.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        data-web-shell-retarget-branch-select=""
                      >
                        {!targetBranch && (
                          <option value="" disabled>
                            {t('sidebar.sessionPrRetargetBranchLabel')}
                          </option>
                        )}
                        {candidateBranches.map((branch) => {
                          const tags: string[] = [];
                          if (branch === stackContext?.recommendedBaseBranch) {
                            tags.push(
                              t('sidebar.sessionPrRetargetRecommendedTag'),
                            );
                          }
                          if (branch === data.defaultBranch) {
                            tags.push(t('sidebar.sessionPrRetargetDefaultTag'));
                          }
                          const suffix =
                            tags.length > 0 ? ` (${tags.join(' · ')})` : '';
                          return (
                            <option key={branch} value={branch}>
                              {branch}
                              {suffix}
                            </option>
                          );
                        })}
                      </select>
                    ) : (
                      <input
                        id={`retarget-branch-select-${pr.number}`}
                        type="text"
                        value={customBranch}
                        disabled={
                          busyAction !== null || data.viewerCanUpdate === false
                        }
                        placeholder={t(
                          'sidebar.sessionPrRetargetCustomPlaceholder',
                        )}
                        onChange={(event) => {
                          userPickedModeRef.current = true;
                          userPickedSelectionRef.current = true;
                          setUseCustomBranch(true);
                          setCustomBranch(event.target.value);
                          setSubmitError(undefined);
                        }}
                        className="h-9 rounded-md border border-input bg-background px-2.5 font-mono text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        data-web-shell-retarget-branch-input=""
                      />
                    )}

                    {showCustomBranch &&
                      customBranch.trim().length > 0 &&
                      !targetBranchValid && (
                        <div
                          className="text-xs text-destructive"
                          data-web-shell-retarget-invalid-branch=""
                        >
                          {t('sidebar.sessionPrRetargetInvalidBranch')}
                        </div>
                      )}

                    {data.branchesTruncated && (
                      <div className="text-[11px] text-muted-foreground">
                        {t('sidebar.sessionPrRetargetTruncatedHint')}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {!loading && !loadError && (baseMismatch || submitError) && (
            <div
              role="alert"
              className="flex flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-2.5 text-xs text-destructive"
              data-web-shell-retarget-submit-error=""
            >
              <div className="flex items-start gap-1.5 [overflow-wrap:anywhere]">
                <AlertCircleIcon
                  className="mt-0.5 size-3.5 shrink-0"
                  aria-hidden="true"
                />
                <span>
                  {baseMismatch
                    ? t('sidebar.sessionPrRetargetBaseMismatch')
                    : submitError}
                </span>
              </div>
              {baseMismatch && canDirectApi && (
                <div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="max-md:min-h-11"
                    data-web-shell-retarget-reload-after-mismatch=""
                    onClick={() => void loadRetargetInfo(true)}
                  >
                    <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                    {t('sidebar.sessionPrMergeRetry')}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="shrink-0 gap-2 border-t border-border/60 pt-3">
          <Button
            type="button"
            variant="outline"
            className="max-md:min-h-11"
            disabled={busyAction !== null}
            onClick={() => onOpenChange(false)}
          >
            {t('sidebar.stackSync.cancel')}
          </Button>
          {mode === 'sync' && canSessionSync ? (
            <Button
              type="button"
              className="max-md:min-h-11"
              disabled={busyAction !== null || !canSubmitSync}
              data-web-shell-retarget-submit-sync=""
              onClick={() => void handleSyncSubmit()}
            >
              {busyAction === 'sync' ? (
                <Spinner className="size-3.5" />
              ) : (
                <SendIcon className="size-3.5" aria-hidden="true" />
              )}
              <span>
                {busyAction === 'sync'
                  ? t('sidebar.sessionPrRetargetSyncSending')
                  : t('sidebar.sessionPrRetargetSyncSend')}
              </span>
            </Button>
          ) : (
            <Button
              type="button"
              className="max-md:min-h-11"
              disabled={!canSubmitDirect}
              data-web-shell-retarget-submit-direct=""
              onClick={() => {
                userPickedModeRef.current = true;
                userPickedSelectionRef.current = true;
                void handleDirectSubmit();
              }}
            >
              {busyAction === 'direct' ? (
                <Spinner className="size-3.5" />
              ) : (
                <GitBranchIcon className="size-3.5" aria-hidden="true" />
              )}
              <span>
                {busyAction === 'direct'
                  ? t('sidebar.sessionPrRetargetSubmitting')
                  : t('sidebar.sessionPrRetargetConfirmDirect')}
              </span>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
