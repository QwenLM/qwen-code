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
  CopyIcon,
  GitBranchIcon,
  RefreshCwIcon,
} from 'lucide-react';
import { useCopiedFlash } from '../../../hooks/useCopiedFlash';
import { useI18n } from '../../../i18n';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../../utils/clipboard';
import {
  delegateOverlayEscape,
  isImeComposingEscape,
  isTopOverlay,
  useOverlayLayer,
} from '../../overlays/overlay-stack';
import { Alert, AlertDescription, AlertTitle } from '../../ui/alert';
import { Button } from '../../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/dialog';
import { Input } from '../../ui/input';
import { Label } from '../../ui/label';
import { Spinner } from '../../ui/spinner';
import {
  isWorkerGatewayClientError,
  type WorkerGatewayClient,
  type WorkerGatewayClientError,
} from './worker-gateway-client';
import {
  buildAddRootCommand,
  extractWorktreeErrorDetails,
  formatWorktreeTargetPathPreview,
  isValidWorktreeBaseRef,
  isValidWorktreeBranchName,
  withWorktreeTimeout,
  type WorktreeCreateResult,
  type WorktreeInspectResult,
} from './worker-worktree-client';
import {
  useWorkerWorkspaceMessages,
  worktreeFailureMessage,
  type WorkerWorkspaceMessages,
} from './worker-workspace-messages';

export interface PersonalWorkerWorktreeCreateDialogProps {
  readonly open: boolean;
  readonly workspaceId: string;
  readonly label: string;
  readonly canonicalRoot?: string;
  readonly inspectWorktree: WorkerGatewayClient['inspectWorktree'];
  readonly createWorktree: WorkerGatewayClient['createWorktree'];
  readonly onCreated: (result: WorktreeCreateResult) => void;
  readonly onWorkspaceBound?: () => void;
  readonly onOpenChange: (open: boolean) => void;
  readonly returnFocusRef?: React.RefObject<HTMLElement | null>;
}

interface ParentOutsideRootsState {
  readonly parentDir?: string;
  readonly hint?: string;
  readonly suggestedParents: readonly string[];
}

function createIdempotencyKey(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return `wt-${crypto.randomUUID()}`;
  }
  return `wt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function formatCreateError(
  failure: WorkerGatewayClientError,
  copy: WorkerWorkspaceMessages,
): string {
  switch (failure.code) {
    case 'worktree_branch_conflict':
      return copy.worktreeBranchConflict;
    case 'worktree_path_conflict':
      return copy.worktreePathConflict;
    case 'worktree_invalid_ref':
      return copy.worktreeInvalidRef;
    case 'worktree_busy':
      return copy.worktreeBusy;
    default:
      return worktreeFailureMessage(
        copy,
        failure.code,
        copy.worktreeCreateFailed,
      );
  }
}

export const PersonalWorkerWorktreeCreateDialog = React.forwardRef<
  HTMLDivElement,
  PersonalWorkerWorktreeCreateDialogProps
>(function PersonalWorkerWorktreeCreateDialog(
  {
    open,
    workspaceId,
    label,
    canonicalRoot,
    inspectWorktree,
    createWorktree,
    onCreated,
    onWorkspaceBound,
    onOpenChange,
    returnFocusRef,
  },
  ref,
) {
  const { t } = useI18n();
  const copy = useWorkerWorkspaceMessages();

  const formId = useId();
  const branchNameId = useId();
  const branchErrorId = useId();
  const existingBranchId = useId();
  const baseRefId = useId();
  const baseRefErrorId = useId();
  const baseRefListId = useId();
  const displayNameId = useId();
  const displayNameErrorId = useId();
  const targetParentId = useId();

  const [inspectLoading, setInspectLoading] = useState(false);
  const [inspectResult, setInspectResult] =
    useState<WorktreeInspectResult | null>(null);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [parentOutsideRoots, setParentOutsideRoots] =
    useState<ParentOutsideRootsState | null>(null);
  const [inspectNonce, setInspectNonce] = useState(0);

  const [existingBranch, setExistingBranch] = useState(false);
  const [branchName, setBranchName] = useState('');
  const [selectedExistingBranch, setSelectedExistingBranch] = useState('');
  const [customBaseRef, setCustomBaseRef] = useState<string>();
  const baseRef = customBaseRef ?? inspectResult?.currentBranch ?? 'HEAD';
  const [displayName, setDisplayName] = useState('');
  const [selectedParentPath, setSelectedParentPath] = useState('');
  const [commandCopied, flashCopied] = useCopiedFlash();
  const [submitting, setSubmitting] = useState(false);
  const [workspaceBound, setWorkspaceBound] = useState(false);
  const [bindingUncertain, setBindingUncertain] = useState<
    'retained' | 'timeout' | null
  >(null);
  const [retainedRoot, setRetainedRoot] = useState<string>();
  const [submitError, setSubmitError] = useState<string | null>(null);

  const idempotencyKeyRef = useRef<string | null>(null);
  const submitControllerRef = useRef<AbortController | null>(null);
  const copyRef = useRef(copy);
  copyRef.current = copy;

  const resetIdempotency = useCallback(() => {
    idempotencyKeyRef.current = null;
  }, []);

  const requestClose = useCallback(() => {
    if (submitting) return;
    onOpenChange(false);
  }, [onOpenChange, submitting]);

  const shellId = useOverlayLayer({
    active: open,
    band: 'modal',
    preserveImeEscape: true,
    onEscape: requestClose,
  });

  useEffect(() => {
    setWorkspaceBound(false);
    setBindingUncertain(null);
    setRetainedRoot(undefined);
    setExistingBranch(false);
    setBranchName('');
    setSelectedExistingBranch('');
    setCustomBaseRef(undefined);
    setDisplayName('');
    return () => submitControllerRef.current?.abort();
  }, [open, workspaceId]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setInspectLoading(true);
    setInspectResult(null);
    setInspectError(null);
    setUnsupported(false);
    setParentOutsideRoots(null);
    setSelectedParentPath('');
    setSubmitError(null);
    resetIdempotency();

    void withWorktreeTimeout(controller.signal, (signal) =>
      inspectWorktree(workspaceId, signal),
    ).then(
      (result) => {
        if (controller.signal.aborted) return;
        setInspectResult(result);
        setSelectedExistingBranch((branch) =>
          branch !== result.currentBranch && result.branches.includes(branch)
            ? branch
            : '',
        );
        if (
          result.isGitRepo &&
          !result.canCreate &&
          result.createBlocker === 'worktree_parent_outside_allowed_roots'
        ) {
          setParentOutsideRoots({
            parentDir: result.parentDir,
            hint: result.hint,
            suggestedParents: result.suggestedParents,
          });
        }
        setInspectLoading(false);
      },
      (failure: unknown) => {
        if (controller.signal.aborted) return;
        setInspectLoading(false);
        if (
          isWorkerGatewayClientError(failure) &&
          (failure.status === 501 || failure.code === 'worktree_unsupported')
        ) {
          setUnsupported(true);
          return;
        }
        if ((failure as { name?: string })?.name === 'TimeoutError') {
          setInspectError(copyRef.current.worktreeRequestTimedOut);
          return;
        }
        setInspectError(
          isWorkerGatewayClientError(failure)
            ? worktreeFailureMessage(
                copyRef.current,
                failure.code,
                copyRef.current.worktreeInspectFailed,
              )
            : copyRef.current.worktreeInspectFailed,
        );
      },
    );

    return () => {
      controller.abort();
    };
  }, [open, workspaceId, inspectWorktree, inspectNonce, resetIdempotency]);

  const activeBranch = existingBranch
    ? selectedExistingBranch.trim()
    : branchName.trim();
  const availableExistingBranches = (inspectResult?.branches ?? []).filter(
    (branch) => branch !== inspectResult?.currentBranch,
  );
  const existingBranchConflict =
    !existingBranch && (inspectResult?.branches ?? []).includes(activeBranch);
  const trimmedBaseRef = baseRef.trim();
  const trimmedDisplayName = displayName.trim();

  const branchSyntaxInvalid =
    !existingBranch &&
    branchName.trim().length > 0 &&
    !isValidWorktreeBranchName(branchName.trim());
  const baseRefSyntaxInvalid =
    !existingBranch &&
    trimmedBaseRef.length > 0 &&
    !isValidWorktreeBaseRef(trimmedBaseRef);
  const displayNameInvalid =
    trimmedDisplayName.length > 128 || /\p{Cc}/u.test(trimmedDisplayName);

  const effectiveTargetParent =
    selectedParentPath || inspectResult?.defaultTargetParent || null;
  const parentReady = Boolean(
    inspectResult?.isGitRepo &&
      (inspectResult.canCreate || selectedParentPath.length > 0),
  );
  const previewPath = formatWorktreeTargetPathPreview(
    effectiveTargetParent,
    inspectResult?.mainRepoRoot ?? canonicalRoot,
    activeBranch,
    copy.worktreeBranchWord,
  );

  const baseRefOptions = React.useMemo(() => {
    const items: string[] = [];
    const seen = new Set<string>();
    const add = (value: string | null | undefined) => {
      if (!value || seen.has(value)) return;
      seen.add(value);
      items.push(value);
    };
    add(inspectResult?.currentBranch);
    for (const branch of inspectResult?.branches ?? []) {
      add(branch);
    }
    add('HEAD');
    return items;
  }, [inspectResult]);

  const defaultDisplayNamePlaceholder = activeBranch
    ? `${label} (${activeBranch})`
    : `${label} (${copy.worktreeBranchWord})`;

  const canSubmit = Boolean(
    !workspaceBound &&
      !bindingUncertain &&
      !inspectLoading &&
      !submitting &&
      !unsupported &&
      !inspectError &&
      inspectResult?.isGitRepo &&
      parentReady &&
      activeBranch.length > 0 &&
      isValidWorktreeBranchName(activeBranch) &&
      !baseRefSyntaxInvalid &&
      !displayNameInvalid &&
      !existingBranchConflict &&
      (!existingBranch || selectedExistingBranch.length > 0),
  );

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    const controller = new AbortController();
    submitControllerRef.current = controller;
    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current = createIdempotencyKey();
    }
    try {
      const result = await withWorktreeTimeout(controller.signal, (signal) =>
        createWorktree(
          workspaceId,
          {
            branchName: activeBranch,
            ...(existingBranch
              ? { existingBranch: true }
              : trimmedBaseRef
                ? { baseRef: trimmedBaseRef }
                : {}),
            ...(trimmedDisplayName ? { displayName: trimmedDisplayName } : {}),
            ...(selectedParentPath ? { parentPath: selectedParentPath } : {}),
            idempotencyKey: idempotencyKeyRef.current ?? undefined,
          },
          signal,
        ),
      );
      if (controller.signal.aborted) return;
      onCreated(result);
      onOpenChange(false);
    } catch (failure: unknown) {
      if (controller.signal.aborted) return;
      const error = isWorkerGatewayClientError(failure) ? failure : undefined;
      const details = extractWorktreeErrorDetails(error?.details);
      if (details.workspaceBound === true) {
        setWorkspaceBound(true);
        onWorkspaceBound?.();
        return;
      }
      if (details.compensation === 'retained') {
        setBindingUncertain('retained');
        setRetainedRoot(details.canonicalRoot);
        onWorkspaceBound?.();
        return;
      }
      if (details.compensation) {
        setSubmitError(
          details.compensation === 'cleaned'
            ? copy.worktreeRegistrationRollbackCleaned
            : copy.worktreeRegistrationRollbackFailed,
        );
        return;
      }
      if (
        (failure as { name?: string })?.name === 'TimeoutError' ||
        error?.status === 504 ||
        error?.code === 'worker_gateway_timeout' ||
        error?.code === 'personal_worker_timeout'
      ) {
        setBindingUncertain('timeout');
        onWorkspaceBound?.();
        return;
      }
      if (!error) {
        setSubmitError(copy.worktreeCreateFailed);
        return;
      }
      if (error.status === 501 || error.code === 'worktree_unsupported') {
        setUnsupported(true);
        return;
      }
      if (
        error.status === 409 &&
        error.code === 'worktree_parent_outside_allowed_roots'
      ) {
        setSelectedParentPath('');
        setInspectResult((prev) =>
          prev
            ? {
                ...prev,
                canCreate: false,
                defaultTargetParent: null,
                createBlocker: 'worktree_parent_outside_allowed_roots',
              }
            : prev,
        );
        setParentOutsideRoots({
          parentDir: details.parentDir,
          hint: details.hint,
          suggestedParents: details.suggestedParents ?? [],
        });
        setSubmitError(null);
        return;
      }
      setSubmitError(formatCreateError(error, copy));
    } finally {
      if (submitControllerRef.current === controller) {
        submitControllerRef.current = null;
      }
      setSubmitting(false);
    }
  }

  const addRootCommand = parentOutsideRoots?.hint
    ? buildAddRootCommand(parentOutsideRoots.parentDir)
    : '';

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
          <DialogTitle className="pe-8">{copy.createWorktreeTitle}</DialogTitle>
          <DialogDescription
            role={workspaceBound || bindingUncertain ? 'status' : undefined}
          >
            {workspaceBound
              ? copy.worktreeWorkspaceBound
              : bindingUncertain === 'retained'
                ? `${copy.worktreeRegistrationRetained}${
                    retainedRoot ? ` ${retainedRoot}` : ''
                  }`
                : bindingUncertain === 'timeout'
                  ? copy.worktreeRequestTimedOut
                  : copy.createWorktreeDescription}
          </DialogDescription>
        </DialogHeader>

        {workspaceBound || bindingUncertain ? null : inspectLoading ? (
          <div
            role="status"
            className="flex items-center gap-2 py-4 text-sm text-muted-foreground"
          >
            <Spinner className="size-4 shrink-0" />
            <span>{copy.worktreeInspectLoading}</span>
          </div>
        ) : unsupported ? (
          <Alert>
            <AlertTriangleIcon aria-hidden="true" />
            <AlertDescription>{copy.worktreeUnsupported}</AlertDescription>
          </Alert>
        ) : inspectError ? (
          <Alert variant="destructive">
            <AlertTriangleIcon aria-hidden="true" />
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>{inspectError}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setInspectNonce((value) => value + 1)}
              >
                <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                {t('common.retry')}
              </Button>
            </AlertDescription>
          </Alert>
        ) : inspectResult && !inspectResult.isGitRepo ? (
          <Alert>
            <AlertTriangleIcon aria-hidden="true" />
            <AlertDescription>{copy.worktreeNotGitRepo}</AlertDescription>
          </Alert>
        ) : (
          <form
            id={formId}
            className="grid gap-3.5"
            onSubmit={(event) => {
              void handleSubmit(event);
            }}
          >
            {(inspectResult?.mainRepoRoot || canonicalRoot) && (
              <div className="grid gap-1.5 rounded-lg border bg-muted/40 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-muted-foreground">
                    {copy.worktreeMainRepoLabel}
                  </span>
                  <span
                    dir="ltr"
                    className="font-mono text-foreground [overflow-wrap:anywhere] select-text"
                  >
                    {inspectResult?.mainRepoRoot ?? canonicalRoot}
                  </span>
                </div>
                {inspectResult && (
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="text-muted-foreground">
                      {copy.worktreeCurrentBranchLabel}
                    </span>
                    <span className="inline-flex items-center gap-1 font-mono text-foreground">
                      <GitBranchIcon
                        size={12}
                        className="shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <bdi>
                        {inspectResult.currentBranch ?? t('git.detached')}
                      </bdi>
                    </span>
                  </div>
                )}
              </div>
            )}

            {parentOutsideRoots && (
              <Alert variant="destructive">
                <AlertTriangleIcon aria-hidden="true" />
                <AlertTitle>
                  {parentOutsideRoots.hint
                    ? copy.worktreeParentOutsideRootsTitle
                    : copy.worktreeParentNotEligibleTitle}
                </AlertTitle>
                <AlertDescription className="grid gap-2">
                  <p>
                    {parentOutsideRoots.hint
                      ? copy.worktreeParentOutsideRootsBody(
                          parentOutsideRoots.parentDir,
                        )
                      : copy.worktreeParentNotEligibleBody}
                  </p>
                  {addRootCommand && (
                    <pre
                      dir="ltr"
                      tabIndex={0}
                      className="max-w-full overflow-x-auto rounded border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground"
                    >
                      {addRootCommand}
                    </pre>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    {addRootCommand && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          void writeClipboardText(addRootCommand).then(
                            flashCopied,
                            warnClipboardWriteFailure,
                          );
                        }}
                      >
                        {commandCopied ? (
                          <CheckIcon className="size-3.5" aria-hidden="true" />
                        ) : (
                          <CopyIcon className="size-3.5" aria-hidden="true" />
                        )}
                        {commandCopied
                          ? copy.worktreeCommandCopied
                          : copy.worktreeCopyCommand}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={submitting}
                      onClick={() => setInspectNonce((value) => value + 1)}
                    >
                      <RefreshCwIcon className="size-3.5" aria-hidden="true" />
                      {t('common.retry')}
                    </Button>
                  </div>
                  <span role="status" className="sr-only">
                    {commandCopied ? copy.worktreeCommandCopied : ''}
                  </span>
                </AlertDescription>
              </Alert>
            )}

            {parentOutsideRoots &&
              inspectResult?.isGitRepo &&
              parentOutsideRoots.suggestedParents.length > 0 && (
                <div className="grid gap-1.5">
                  <Label htmlFor={targetParentId}>
                    {copy.worktreeTargetParentLabel}
                  </Label>
                  <select
                    id={targetParentId}
                    dir="ltr"
                    disabled={submitting}
                    value={selectedParentPath}
                    onChange={(event) => {
                      resetIdempotency();
                      setSelectedParentPath(event.target.value);
                      setSubmitError(null);
                    }}
                    className="h-9 w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 py-1 font-mono text-xs transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30"
                  >
                    <option value="">
                      {copy.worktreeTargetParentPlaceholder}
                    </option>
                    {parentOutsideRoots.suggestedParents.map((parent) => (
                      <option key={parent} value={parent}>
                        {parent}
                      </option>
                    ))}
                  </select>
                </div>
              )}

            {inspectResult?.isGitRepo && (
              <>
                <div className="grid gap-1.5">
                  <span className="text-sm leading-none font-medium">
                    {copy.worktreeBranchModeLabel}
                  </span>
                  <div
                    role="group"
                    aria-label={copy.worktreeBranchModeLabel}
                    className="grid grid-cols-2 gap-2"
                  >
                    <button
                      type="button"
                      aria-pressed={!existingBranch}
                      disabled={submitting}
                      onClick={() => {
                        resetIdempotency();
                        setExistingBranch(false);
                        setSubmitError(null);
                      }}
                      className={`min-h-9 rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                        !existingBranch
                          ? 'border-primary bg-primary/10 text-foreground'
                          : 'border-input bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground'
                      }`}
                    >
                      {copy.worktreeModeNewBranch}
                    </button>
                    <button
                      type="button"
                      aria-pressed={existingBranch}
                      disabled={submitting}
                      onClick={() => {
                        resetIdempotency();
                        setExistingBranch(true);
                        setSubmitError(null);
                      }}
                      className={`min-h-9 rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                        existingBranch
                          ? 'border-primary bg-primary/10 text-foreground'
                          : 'border-input bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground'
                      }`}
                    >
                      {copy.worktreeModeExistingBranch}
                    </button>
                  </div>
                </div>

                {existingBranch ? (
                  availableExistingBranches.length > 0 ? (
                    <div className="grid gap-1.5">
                      <Label htmlFor={existingBranchId}>
                        {copy.worktreeExistingBranchLabel}
                      </Label>
                      <select
                        id={existingBranchId}
                        dir="ltr"
                        disabled={submitting}
                        value={selectedExistingBranch}
                        onChange={(event) => {
                          resetIdempotency();
                          setSelectedExistingBranch(event.target.value);
                          setSubmitError(null);
                        }}
                        className="h-9 w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 py-1 font-mono text-sm transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30"
                      >
                        <option value="" disabled>
                          {copy.worktreeModeExistingBranch}…
                        </option>
                        {availableExistingBranches.map((branch) => (
                          <option key={branch} value={branch}>
                            {branch}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : (
                    <p role="status" className="text-xs text-muted-foreground">
                      {copy.worktreeNoExistingBranches}
                    </p>
                  )
                ) : (
                  <>
                    <div className="grid gap-1.5">
                      <Label htmlFor={baseRefId}>
                        {copy.worktreeBaseRefLabel}
                      </Label>
                      <Input
                        id={baseRefId}
                        dir="ltr"
                        list={baseRefListId}
                        value={baseRef}
                        disabled={submitting}
                        placeholder={copy.worktreeBaseRefPlaceholder}
                        aria-invalid={baseRefSyntaxInvalid || undefined}
                        aria-describedby={
                          baseRefSyntaxInvalid ? baseRefErrorId : undefined
                        }
                        onChange={(event) => {
                          resetIdempotency();
                          setCustomBaseRef(event.target.value);
                          setSubmitError(null);
                        }}
                      />
                      <datalist id={baseRefListId}>
                        {baseRefOptions.map((option) => (
                          <option key={option} value={option} />
                        ))}
                      </datalist>
                      {baseRefSyntaxInvalid && (
                        <p
                          id={baseRefErrorId}
                          role="alert"
                          className="text-xs text-destructive"
                        >
                          {copy.worktreeInvalidBaseRef}
                        </p>
                      )}
                    </div>

                    <div className="grid gap-1.5">
                      <Label htmlFor={branchNameId}>
                        {copy.worktreeBranchNameLabel}
                      </Label>
                      <Input
                        id={branchNameId}
                        dir="ltr"
                        value={branchName}
                        disabled={submitting}
                        placeholder={copy.worktreeBranchPlaceholder}
                        aria-invalid={
                          branchSyntaxInvalid || existingBranchConflict
                            ? true
                            : undefined
                        }
                        aria-describedby={
                          branchSyntaxInvalid || existingBranchConflict
                            ? branchErrorId
                            : undefined
                        }
                        onChange={(event) => {
                          resetIdempotency();
                          setBranchName(event.target.value);
                          setSubmitError(null);
                        }}
                      />
                      {(branchSyntaxInvalid || existingBranchConflict) && (
                        <p
                          id={branchErrorId}
                          role="alert"
                          className="text-xs text-destructive"
                        >
                          {branchSyntaxInvalid
                            ? copy.worktreeInvalidBranchName
                            : copy.worktreeBranchConflict}
                        </p>
                      )}
                    </div>
                  </>
                )}

                <div className="grid gap-1.5">
                  <Label htmlFor={displayNameId}>
                    {copy.worktreeDisplayNameLabel}
                  </Label>
                  <Input
                    id={displayNameId}
                    value={displayName}
                    maxLength={128}
                    disabled={submitting}
                    placeholder={defaultDisplayNamePlaceholder}
                    aria-invalid={displayNameInvalid || undefined}
                    aria-describedby={
                      displayNameInvalid ? displayNameErrorId : undefined
                    }
                    onChange={(event) => {
                      resetIdempotency();
                      setDisplayName(event.target.value);
                      setSubmitError(null);
                    }}
                  />
                  {displayNameInvalid && (
                    <p
                      id={displayNameErrorId}
                      role="alert"
                      className="text-xs text-destructive"
                    >
                      {t('managed.newWorkspaceNameInvalid')}
                    </p>
                  )}
                </div>

                {previewPath && (
                  <div className="grid gap-1">
                    <span className="text-xs text-muted-foreground">
                      {copy.worktreeTargetPathLabel}
                    </span>
                    <div
                      dir="ltr"
                      data-testid="worktree-target-path-preview"
                      className="max-w-full overflow-x-auto rounded-md border bg-muted/50 px-2.5 py-1.5 font-mono text-xs whitespace-nowrap text-foreground select-text"
                    >
                      {previewPath}
                    </div>
                  </div>
                )}
              </>
            )}

            {submitError && (
              <Alert variant="destructive">
                <AlertTriangleIcon aria-hidden="true" />
                <AlertDescription>{submitError}</AlertDescription>
              </Alert>
            )}
          </form>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            onClick={requestClose}
          >
            {workspaceBound || bindingUncertain
              ? t('common.close')
              : copy.cancel}
          </Button>
          {!workspaceBound && !bindingUncertain && (
            <Button type="submit" form={formId} disabled={!canSubmit}>
              {submitting ? (
                <>
                  <Spinner className="size-3.5" />
                  {copy.worktreeCreating}
                </>
              ) : (
                copy.worktreeCreateSubmit
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
});
