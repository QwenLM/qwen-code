import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonSessionPrInfo,
  DaemonSessionPrMergeInfo,
  DaemonSessionPrMergeMethod,
} from '@qwen-code/sdk/daemon';
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  GitMergeIcon,
  RefreshCwIcon,
  TimerIcon,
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
  type SessionPrMergeHandlers,
} from './session-pr-actions';
import {
  isSameStackBranchRef,
  isValidTargetBranchName,
  type SessionPrStackRetargetContext,
} from './session-pr-stack-context';

export interface MergePrDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pr: DaemonSessionPrInfo;
  mergeActions: SessionPrMergeHandlers;
  stackContext?: SessionPrStackRetargetContext;
  onOpenRetarget?: () => void;
  /** The panel knows the loaded files belong to another head. */
  headMismatch?: boolean;
  /** Head the panel's decision reports, to compare against merge info. */
  panelHeadSha?: string;
  onReloadHead?: () => void;
  onActionCompleted: (outcome: {
    action: 'merged' | 'auto_merge_enabled' | 'auto_merge_disabled';
    method?: DaemonSessionPrMergeMethod;
    pr?: DaemonSessionPrInfo;
  }) => void;
}

const COMMIT_TITLE_MAX = 256;
const COMMIT_MESSAGE_MAX = 4000;

function pickDefaultMethod(
  allowed: readonly DaemonSessionPrMergeMethod[],
): DaemonSessionPrMergeMethod | undefined {
  if (allowed.includes('squash')) return 'squash';
  return allowed[0];
}

function getDefaultCommitFields(
  info: DaemonSessionPrMergeInfo | undefined,
  method: DaemonSessionPrMergeMethod | undefined,
): {
  title: string;
  message: string;
  hasDefault: boolean;
  messageTruncated: boolean;
} {
  if (!info?.defaultCommitMessages || !method || method === 'rebase') {
    return {
      title: '',
      message: '',
      hasDefault: false,
      messageTruncated: false,
    };
  }
  const entry =
    method === 'squash'
      ? info.defaultCommitMessages.squash
      : info.defaultCommitMessages.merge;
  if (!entry) {
    return {
      title: '',
      message: '',
      hasDefault: false,
      messageTruncated: false,
    };
  }
  return {
    title: entry.title ?? '',
    message: entry.message ?? '',
    hasDefault: entry.title !== undefined || entry.message !== undefined,
    messageTruncated: entry.messageTruncated === true,
  };
}

export function MergePrDialog({
  open,
  onOpenChange,
  pr,
  mergeActions,
  stackContext,
  onOpenRetarget,
  headMismatch = false,
  panelHeadSha,
  onReloadHead,
  onActionCompleted,
}: MergePrDialogProps) {
  const { t } = useI18n();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>();
  const [data, setData] = useState<DaemonSessionPrMergeInfo | undefined>();
  const [selectedMethod, setSelectedMethod] = useState<
    DaemonSessionPrMergeMethod | undefined
  >();
  const [commitTitle, setCommitTitle] = useState('');
  const [commitMessage, setCommitMessage] = useState('');
  const [titleEdited, setTitleEdited] = useState(false);
  const [messageEdited, setMessageEdited] = useState(false);
  const [busyAction, setBusyAction] = useState<
    'merge' | 'enable_auto_merge' | 'disable_auto_merge' | null
  >(null);
  const [submitError, setSubmitError] = useState<string | undefined>();
  const [acknowledgedHeadSha, setAcknowledgedHeadSha] = useState<
    string | undefined
  >();
  const draftHeadShaRef = useRef<string | undefined>(undefined);
  const selectedMethodRef = useRef<DaemonSessionPrMergeMethod | undefined>(
    undefined,
  );
  const titleEditedRef = useRef(false);
  const messageEditedRef = useRef(false);
  const loadGenRef = useRef(0);
  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const prRef = useRef(pr);
  const mergeActionsRef = useRef(mergeActions);
  prRef.current = pr;
  mergeActionsRef.current = mergeActions;
  selectedMethodRef.current = selectedMethod;
  titleEditedRef.current = titleEdited;
  messageEditedRef.current = messageEdited;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadGenRef.current += 1;
    };
  }, []);

  const loadMergeInfo = useCallback(async () => {
    const gen = ++loadGenRef.current;
    setLoading(true);
    setLoadError(undefined);
    try {
      const info = await mergeActionsRef.current.getMergeInfo(prRef.current);
      if (!mountedRef.current || loadGenRef.current !== gen) return;
      setData(info);
      // Remember the head the draft was written against so a later reload can
      // ask for explicit confirmation instead of silently retargeting it.
      if (draftHeadShaRef.current === undefined) {
        draftHeadShaRef.current = info.headSha;
      }
      const preferred =
        info.autoMergeRequest?.mergeMethod &&
        info.allowedMergeMethods.includes(info.autoMergeRequest.mergeMethod)
          ? info.autoMergeRequest.mergeMethod
          : pickDefaultMethod(info.allowedMergeMethods);
      // A reload must not silently replace an explicitly chosen method or
      // discard user-edited commit fields: keep them while still valid and only
      // refresh untouched fields from the new head's defaults.
      const nextMethod =
        selectedMethodRef.current &&
        info.allowedMergeMethods.includes(selectedMethodRef.current)
          ? selectedMethodRef.current
          : preferred;
      setSelectedMethod(nextMethod);
      const defaults = getDefaultCommitFields(info, nextMethod);
      if (!titleEditedRef.current) {
        setCommitTitle(defaults.title);
      }
      if (!messageEditedRef.current) {
        setCommitMessage(defaults.message);
      }
    } catch (error) {
      if (!mountedRef.current || loadGenRef.current !== gen) return;
      setLoadError(extractPrActionErrorMessage(error));
    } finally {
      if (mountedRef.current && loadGenRef.current === gen) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open) {
      loadGenRef.current += 1;
      busyRef.current = false;
      setLoading(false);
      setLoadError(undefined);
      setSubmitError(undefined);
      setBusyAction(null);
      return;
    }
    setData(undefined);
    setSelectedMethod(undefined);
    setCommitTitle('');
    setCommitMessage('');
    setTitleEdited(false);
    setMessageEdited(false);
    setSubmitError(undefined);
    setAcknowledgedHeadSha(undefined);
    draftHeadShaRef.current = undefined;
    selectedMethodRef.current = undefined;
    titleEditedRef.current = false;
    messageEditedRef.current = false;
    void loadMergeInfo();
  }, [open, pr.url, loadMergeInfo]);

  const methodLabel = (method: DaemonSessionPrMergeMethod): string => {
    switch (method) {
      case 'squash':
        return t('sidebar.sessionPrMergeMethodSquash');
      case 'merge':
        return t('sidebar.sessionPrMergeMethodMerge');
      case 'rebase':
      default:
        return t('sidebar.sessionPrMergeMethodRebase');
    }
  };

  const headSha = data?.headSha;
  const allowedMethods = data?.allowedMergeMethods ?? [];
  const activeMethod =
    selectedMethod && allowedMethods.includes(selectedMethod)
      ? selectedMethod
      : pickDefaultMethod(allowedMethods);
  const isOpenPr = data?.state === 'open';
  const hasConflict =
    data?.mergeable === 'conflicting' || data?.mergeStateStatus === 'dirty';
  const isDraft = data?.isDraft === true || data?.mergeStateStatus === 'draft';
  const isUnstable =
    !isDraft && !hasConflict && data?.mergeStateStatus === 'unstable';
  const isBlocked =
    !isDraft &&
    !hasConflict &&
    (data?.mergeStateStatus === 'blocked' ||
      data?.mergeStateStatus === 'behind');
  const isMergeQueueBranch = data?.isMergeQueueEnabled === true;
  const autoMergeUnsupportedByState =
    !isDraft &&
    !hasConflict &&
    !isMergeQueueBranch &&
    (data?.mergeStateStatus === 'clean' ||
      data?.mergeStateStatus === 'has_hooks' ||
      data?.mergeStateStatus === 'unstable');
  const showUnstableHint =
    isUnstable &&
    data?.autoMergeRequest === null &&
    data?.autoMergeAllowed === true;

  // A successful merge-info read can still lag the refreshed panel, so compare
  // the two known heads instead of trusting merge info alone.
  const mergeInfoDisagreesWithPanel =
    open &&
    Boolean(headSha) &&
    Boolean(panelHeadSha) &&
    headSha !== panelHeadSha;
  const effectiveHeadMismatch = headMismatch || mergeInfoDisagreesWithPanel;
  // A head change must never discard the draft or a pending submission: pause
  // the actions and let the user reload and confirm the new head explicitly.
  const needsHeadConfirmation =
    open &&
    !effectiveHeadMismatch &&
    Boolean(headSha) &&
    draftHeadShaRef.current !== undefined &&
    draftHeadShaRef.current !== headSha &&
    acknowledgedHeadSha !== headSha;
  const headBlocked = effectiveHeadMismatch || needsHeadConfirmation;
  // While merge info is loading or failed, `data` is the previous snapshot, so
  // head-dependent writes must not be offered against it.
  const staleMergeInfo = loading || Boolean(loadError);

  const canMergeNow =
    isOpenPr &&
    !isDraft &&
    !hasConflict &&
    !headBlocked &&
    !staleMergeInfo &&
    Boolean(activeMethod) &&
    Boolean(headSha) &&
    busyAction === null;

  const showEnableAutoMerge =
    isOpenPr &&
    data?.autoMergeAllowed === true &&
    data?.autoMergeRequest === null &&
    !autoMergeUnsupportedByState;

  const canEnableAutoMerge =
    showEnableAutoMerge &&
    !isDraft &&
    !hasConflict &&
    !headBlocked &&
    !staleMergeInfo &&
    Boolean(activeMethod) &&
    Boolean(headSha) &&
    busyAction === null;

  // Disabling auto-merge sends no head and only reduces risk, so a head
  // mismatch must not block the user from turning it off.
  const canDisableAutoMerge =
    isOpenPr && data?.autoMergeRequest !== null && busyAction === null;

  const handleSelectMethod = (method: DaemonSessionPrMergeMethod) => {
    setSelectedMethod(method);
    if (method === 'rebase') return;
    const nextDefaults = getDefaultCommitFields(data, method);
    if (!titleEdited) {
      setCommitTitle(nextDefaults.title);
    }
    if (!messageEdited) {
      setCommitMessage(nextDefaults.message);
    }
  };

  const activeDefaults = getDefaultCommitFields(data, activeMethod);
  const trimmedTitle = commitTitle.trim();
  const trimmedMessage = commitMessage.trim();
  const defaultTitleTrimmed = activeDefaults.title.trim();
  const defaultMessageTrimmed = activeDefaults.message.trim();

  const includeCommitTitle =
    titleEdited &&
    trimmedTitle.length > 0 &&
    (!activeDefaults.hasDefault || trimmedTitle !== defaultTitleTrimmed);

  let commitMessageOverride: string | undefined;
  if (messageEdited) {
    if (activeDefaults.hasDefault && trimmedMessage === defaultMessageTrimmed) {
      commitMessageOverride = undefined;
    } else if (trimmedMessage.length > 0) {
      commitMessageOverride = trimmedMessage;
    } else if (defaultMessageTrimmed.length > 0) {
      commitMessageOverride = '';
    }
  }

  const commitOverrides =
    activeMethod && activeMethod !== 'rebase'
      ? {
          ...(includeCommitTitle ? { commitTitle: trimmedTitle } : {}),
          ...(commitMessageOverride !== undefined
            ? { commitMessage: commitMessageOverride }
            : {}),
        }
      : {};

  const handleMergeNow = async () => {
    if (!canMergeNow || !activeMethod || !headSha || busyRef.current) return;
    const gen = loadGenRef.current;
    busyRef.current = true;
    setBusyAction('merge');
    setSubmitError(undefined);
    try {
      const result = await mergeActions.merge(pr, {
        method: activeMethod,
        expectedHeadSha: headSha,
        ...commitOverrides,
      });
      if (!mountedRef.current || loadGenRef.current !== gen) return;
      onOpenChange(false);
      onActionCompleted({
        action: 'merged',
        method: result.method,
        pr: result.pr,
      });
    } catch (error) {
      if (!mountedRef.current || loadGenRef.current !== gen) return;
      setSubmitError(
        `${t('sidebar.sessionPrMergeFailed')} ${extractPrActionErrorMessage(error)}`,
      );
    } finally {
      if (mountedRef.current && loadGenRef.current === gen) {
        busyRef.current = false;
        setBusyAction(null);
      }
    }
  };

  const handleEnableAutoMerge = async () => {
    if (!canEnableAutoMerge || !activeMethod || !headSha || busyRef.current) {
      return;
    }
    const gen = loadGenRef.current;
    busyRef.current = true;
    setBusyAction('enable_auto_merge');
    setSubmitError(undefined);
    try {
      const result = await mergeActions.enableAutoMerge(pr, {
        method: activeMethod,
        expectedHeadSha: headSha,
        ...commitOverrides,
      });
      if (!mountedRef.current || loadGenRef.current !== gen) return;
      onOpenChange(false);
      onActionCompleted({
        action: 'auto_merge_enabled',
        method: result.method,
        pr: result.pr,
      });
    } catch (error) {
      if (!mountedRef.current || loadGenRef.current !== gen) return;
      setSubmitError(
        `${t('sidebar.sessionPrAutoMergeEnableFailed')} ${extractPrActionErrorMessage(error)}`,
      );
    } finally {
      if (mountedRef.current && loadGenRef.current === gen) {
        busyRef.current = false;
        setBusyAction(null);
      }
    }
  };

  const handleDisableAutoMerge = async () => {
    if (!canDisableAutoMerge || busyRef.current) return;
    const gen = loadGenRef.current;
    busyRef.current = true;
    setBusyAction('disable_auto_merge');
    setSubmitError(undefined);
    try {
      const result = await mergeActions.disableAutoMerge(pr);
      if (!mountedRef.current || loadGenRef.current !== gen) return;
      onOpenChange(false);
      onActionCompleted({
        action: 'auto_merge_disabled',
        pr: result.pr,
      });
    } catch (error) {
      if (!mountedRef.current || loadGenRef.current !== gen) return;
      setSubmitError(
        `${t('sidebar.sessionPrAutoMergeDisableFailed')} ${extractPrActionErrorMessage(error)}`,
      );
    } finally {
      if (mountedRef.current && loadGenRef.current === gen) {
        busyRef.current = false;
        setBusyAction(null);
      }
    }
  };

  const safeHead =
    data?.headRefName && isValidTargetBranchName(data.headRefName)
      ? `${data.headRefName} `
      : '';
  const refSummary =
    data?.baseRefName && isValidTargetBranchName(data.baseRefName)
      ? `${safeHead}→ ${data.baseRefName}`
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
        className="z-[calc(var(--web-shell-popover-z-index,1000)+1)] max-h-[calc(85dvh_-_var(--web-shell-visual-viewport-inset-bottom,0px))] overflow-y-auto sm:max-w-lg"
        overlayProps={{
          className: 'z-[calc(var(--web-shell-popover-z-index,1000)+1)]',
        }}
        data-web-shell-merge-pr-dialog={pr.number}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <GitMergeIcon className="size-4 shrink-0" aria-hidden="true" />
            <span>
              {t('sidebar.sessionPrMergeTitle', { number: pr.number })}
            </span>
          </DialogTitle>
          <DialogDescription>
            {t('sidebar.sessionPrMergeDesc')}
            {data?.viewerLogin ? (
              <span className="mt-1 block text-xs text-muted-foreground">
                {t('sidebar.sessionPrDismissReviewActor', {
                  login: data.viewerLogin,
                })}
              </span>
            ) : null}
          </DialogDescription>
        </DialogHeader>

        {loading && (
          <div
            className="flex items-center gap-2 py-4 text-xs text-muted-foreground"
            data-web-shell-merge-pr-loading=""
          >
            <Spinner className="size-4" />
            <span>{t('sidebar.sessionPrMergeLoading')}</span>
          </div>
        )}

        {!loading && loadError && (
          <div
            role="alert"
            className="flex flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive"
            data-web-shell-merge-pr-load-error=""
          >
            <div className="flex items-start gap-1.5 [overflow-wrap:anywhere]">
              <AlertCircleIcon
                className="mt-0.5 size-3.5 shrink-0"
                aria-hidden="true"
              />
              <span>
                {t('sidebar.sessionPrMergeLoadFailed')} {loadError}
              </span>
            </div>
            <div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="max-md:min-h-11"
                onClick={() => void loadMergeInfo()}
              >
                <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                {t('sidebar.sessionPrMergeRetry')}
              </Button>
            </div>
          </div>
        )}

        {!loading && !loadError && data && data.state !== 'open' && (
          <div
            className="rounded-lg border border-border/60 bg-muted/40 p-3 text-xs text-muted-foreground"
            data-web-shell-merge-pr-terminal=""
          >
            {t('sidebar.sessionPrMergeTerminal')}
          </div>
        )}

        {!loading && !loadError && data?.state === 'open' && (
          <div className="flex flex-col gap-3">
            <div
              className="flex flex-col gap-1 rounded-lg border border-border/70 bg-muted/30 p-3 text-xs"
              data-web-shell-merge-pr-summary=""
            >
              {data.title && (
                <div className="font-medium text-foreground [overflow-wrap:anywhere]">
                  {data.title}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
                {refSummary && (
                  <span className="font-mono text-[11px]">{refSummary}</span>
                )}
                {headSha && (
                  <span className="font-mono text-[11px]">
                    {t('sidebar.sessionPrMergeHeadLabel', {
                      sha: headSha.slice(0, 7),
                    })}
                  </span>
                )}
              </div>
            </div>

            {(stackContext?.needsRetargetAfterUpstreamMerge ||
              stackContext?.targetsOpenUpstreamPr) &&
              stackContext.upstreamPr &&
              isSameStackBranchRef(
                data.baseRefName ?? stackContext.baseRefName,
                stackContext.upstreamPr.headRefName,
              ) && (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-300"
                  data-web-shell-merge-pr-stack-warning={
                    stackContext.needsRetargetAfterUpstreamMerge
                      ? 'upstream-merged'
                      : 'open-upstream'
                  }
                >
                  <span className="[overflow-wrap:anywhere]">
                    {t(
                      stackContext.needsRetargetAfterUpstreamMerge
                        ? 'sidebar.sessionPrMergeUpstreamMergedWarn'
                        : 'sidebar.sessionPrMergeOpenUpstreamWarn',
                      {
                        number: stackContext.upstreamPr.number,
                        base:
                          data.baseRefName ?? stackContext.baseRefName ?? '',
                      },
                    )}
                  </span>
                  {onOpenRetarget && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 shrink-0 px-2 text-xs max-md:min-h-11"
                      data-web-shell-merge-pr-open-retarget=""
                      disabled={busyAction !== null}
                      onClick={() => {
                        onOpenChange(false);
                        onOpenRetarget();
                      }}
                    >
                      {t('sidebar.sessionPrRetarget')}
                    </Button>
                  )}
                </div>
              )}

            {stackContext?.targetsNonDefaultBranch &&
              stackContext.baseRefName &&
              isSameStackBranchRef(
                data.baseRefName ?? stackContext.baseRefName,
                stackContext.baseRefName,
              ) && (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-300"
                  data-web-shell-merge-pr-stack-warning="non-default-base"
                >
                  <span className="[overflow-wrap:anywhere]">
                    {t('sidebar.sessionPrMergeNonDefaultBaseWarn', {
                      base: data.baseRefName ?? stackContext.baseRefName,
                    })}
                  </span>
                  {onOpenRetarget && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 shrink-0 px-2 text-xs max-md:min-h-11"
                      data-web-shell-merge-pr-open-retarget=""
                      disabled={busyAction !== null}
                      onClick={() => {
                        onOpenChange(false);
                        onOpenRetarget();
                      }}
                    >
                      {t('sidebar.sessionPrRetarget')}
                    </Button>
                  )}
                </div>
              )}

            {data.autoMergeRequest && (
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-2.5 text-xs text-emerald-800 dark:text-emerald-300"
                data-web-shell-merge-pr-auto-active=""
              >
                <div className="flex items-center gap-1.5">
                  <TimerIcon className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {t('sidebar.sessionPrAutoMergeEnabledBadge', {
                      method: data.autoMergeRequest.mergeMethod
                        ? methodLabel(data.autoMergeRequest.mergeMethod)
                        : '',
                    })}
                  </span>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!canDisableAutoMerge}
                  className="h-7 px-2 text-xs max-md:min-h-11"
                  data-web-shell-merge-pr-disable-auto=""
                  onClick={() => void handleDisableAutoMerge()}
                >
                  {busyAction === 'disable_auto_merge' ? (
                    <Spinner className="size-3" />
                  ) : null}
                  <span>
                    {busyAction === 'disable_auto_merge'
                      ? t('sidebar.sessionPrAutoMergeDisabling')
                      : t('sidebar.sessionPrAutoMergeDisable')}
                  </span>
                </Button>
              </div>
            )}

            {isDraft && (
              <div
                className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-300"
                data-web-shell-merge-pr-draft-hint=""
              >
                {t('sidebar.sessionPrMergeDraftHint')}
              </div>
            )}

            {hasConflict && (
              <div
                className="rounded-lg border border-destructive/40 bg-destructive/5 p-2.5 text-xs text-destructive"
                data-web-shell-merge-pr-conflict-hint=""
              >
                {t('sidebar.sessionPrMergeConflictHint')}
              </div>
            )}

            {isBlocked && (
              <div
                className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-300"
                data-web-shell-merge-pr-blocked-hint=""
              >
                {t('sidebar.sessionPrMergeBlockedHint')}
              </div>
            )}

            {showUnstableHint && (
              <div
                className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-300"
                data-web-shell-merge-pr-unstable-hint=""
              >
                {t(
                  isMergeQueueBranch
                    ? 'sidebar.sessionPrMergeUnstableQueueHint'
                    : 'sidebar.sessionPrMergeUnstableHint',
                )}
              </div>
            )}

            {allowedMethods.length === 0 ? (
              <div
                className="rounded-lg border border-destructive/40 bg-destructive/5 p-2.5 text-xs text-destructive"
                data-web-shell-merge-pr-no-methods=""
              >
                {t('sidebar.sessionPrMergeNoMethodsAllowed')}
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">
                  {t('sidebar.sessionPrMergeMethodLabel')}
                </span>
                <div
                  role="radiogroup"
                  aria-label={t('sidebar.sessionPrMergeMethodLabel')}
                  className="flex flex-wrap gap-1.5"
                >
                  {allowedMethods.map((method) => {
                    const selected = activeMethod === method;
                    return (
                      <Button
                        key={method}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        variant={selected ? 'default' : 'outline'}
                        size="sm"
                        disabled={busyAction !== null}
                        className="h-8 gap-1.5 px-2.5 text-xs max-md:min-h-11"
                        data-web-shell-merge-method={method}
                        onClick={() => handleSelectMethod(method)}
                      >
                        {selected && (
                          <CheckCircle2Icon
                            className="size-3.5"
                            aria-hidden="true"
                          />
                        )}
                        <span>{methodLabel(method)}</span>
                      </Button>
                    );
                  })}
                </div>
              </div>
            )}

            {activeMethod && activeMethod !== 'rebase' && !isDraft && (
              <div className="flex flex-col gap-2">
                <label className="flex flex-col gap-1 text-xs">
                  <span className="font-medium text-foreground">
                    {t('sidebar.sessionPrMergeCommitTitleLabel')}
                  </span>
                  <input
                    type="text"
                    value={commitTitle}
                    maxLength={COMMIT_TITLE_MAX}
                    disabled={busyAction !== null}
                    placeholder={t(
                      'sidebar.sessionPrMergeCommitTitlePlaceholder',
                    )}
                    className="h-9 rounded-md border border-input bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-web-shell-merge-commit-title=""
                    onChange={(event) => {
                      const nextValue = event.target.value;
                      setCommitTitle(nextValue);
                      setTitleEdited(
                        !activeDefaults.hasDefault ||
                          nextValue.trim() !== defaultTitleTrimmed,
                      );
                    }}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs">
                  <span className="font-medium text-foreground">
                    {t('sidebar.sessionPrMergeCommitMessageLabel')}
                  </span>
                  <textarea
                    rows={commitMessage.includes('\n') ? 4 : 2}
                    value={commitMessage}
                    maxLength={COMMIT_MESSAGE_MAX}
                    disabled={busyAction !== null}
                    placeholder={t(
                      'sidebar.sessionPrMergeCommitMessagePlaceholder',
                    )}
                    className="rounded-md border border-input bg-background p-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-web-shell-merge-commit-message=""
                    onChange={(event) => {
                      const nextValue = event.target.value;
                      setCommitMessage(nextValue);
                      setMessageEdited(
                        !activeDefaults.hasDefault ||
                          nextValue.trim() !== defaultMessageTrimmed,
                      );
                    }}
                  />
                  {activeDefaults.messageTruncated && !messageEdited && (
                    <span
                      className="text-[11px] text-muted-foreground"
                      data-web-shell-merge-commit-message-truncated=""
                    >
                      {t('sidebar.sessionPrMergeCommitMessageTruncatedHint')}
                    </span>
                  )}
                </label>
              </div>
            )}

            {!data.autoMergeAllowed && !data.autoMergeRequest && (
              <div
                className="text-[11px] text-muted-foreground"
                data-web-shell-merge-pr-auto-unavailable=""
              >
                {t('sidebar.sessionPrAutoMergeUnavailableHint')}
              </div>
            )}

            {effectiveHeadMismatch && (
              <div
                role="status"
                className="flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs"
                data-web-shell-merge-pr-head-mismatch=""
              >
                <span>{t('prDecision.headMismatch.warning')}</span>
                {onReloadHead && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busyAction !== null}
                    className="gap-1.5 self-start max-md:min-h-11"
                    data-web-shell-merge-pr-head-reload=""
                    onClick={() => {
                      onReloadHead();
                      void loadMergeInfo();
                    }}
                  >
                    <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                    <span>{t('prDecision.headMismatch.reload')}</span>
                  </Button>
                )}
              </div>
            )}

            {needsHeadConfirmation && headSha && (
              <div
                role="status"
                className="flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs"
                data-web-shell-merge-pr-head-changed=""
              >
                <span>
                  {t('prDecision.headChanged.warning', {
                    draftSha: (draftHeadShaRef.current ?? '').slice(0, 7),
                    newSha: headSha.slice(0, 7),
                  })}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busyAction !== null}
                  className="self-start max-md:min-h-11"
                  data-web-shell-merge-pr-head-confirm=""
                  onClick={() => {
                    // The draft now targets this head; a later move (including
                    // a reset back to an earlier head) must ask again.
                    draftHeadShaRef.current = headSha;
                    setAcknowledgedHeadSha(headSha);
                  }}
                >
                  {t('prDecision.headChanged.confirm', {
                    newSha: headSha.slice(0, 7),
                  })}
                </Button>
              </div>
            )}
          </div>
        )}

        {/* A failed submission must stay visible even when a later reload of
            merge info fails and hides the summary above. */}
        {submitError && (
          <div
            role="alert"
            className="rounded-lg border border-destructive/40 bg-destructive/5 p-2.5 text-xs text-destructive [overflow-wrap:anywhere]"
            data-web-shell-merge-pr-submit-error=""
          >
            {submitError}
          </div>
        )}

        <DialogFooter className="gap-2 sm:gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={busyAction !== null}
            className="max-md:min-h-11"
            onClick={() => onOpenChange(false)}
          >
            {t('sidebar.sessionPrActionCancel')}
          </Button>
          {showEnableAutoMerge && (
            <Button
              type="button"
              variant="secondary"
              disabled={!canEnableAutoMerge}
              className="gap-1.5 max-md:min-h-11"
              data-web-shell-merge-pr-enable-auto=""
              onClick={() => void handleEnableAutoMerge()}
            >
              {busyAction === 'enable_auto_merge' ? (
                <Spinner className="size-3.5" />
              ) : (
                <TimerIcon className="size-3.5" aria-hidden="true" />
              )}
              <span>
                {busyAction === 'enable_auto_merge'
                  ? t('sidebar.sessionPrAutoMergeEnabling')
                  : t('sidebar.sessionPrAutoMergeEnable')}
              </span>
            </Button>
          )}
          {data?.state === 'open' && (
            <Button
              type="button"
              disabled={!canMergeNow}
              className="gap-1.5 max-md:min-h-11"
              data-web-shell-merge-pr-submit=""
              onClick={() => void handleMergeNow()}
            >
              {busyAction === 'merge' ? (
                <Spinner className="size-3.5" />
              ) : (
                <GitMergeIcon className="size-3.5" aria-hidden="true" />
              )}
              <span>
                {busyAction === 'merge'
                  ? t('sidebar.sessionPrMerging')
                  : t('sidebar.sessionPrMergeNow')}
              </span>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
