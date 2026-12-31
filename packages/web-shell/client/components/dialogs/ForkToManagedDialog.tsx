/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  GitForkIcon,
  LockIcon,
  ShieldCheckIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { getComposerDraftStorageKey } from '../../hooks/useComposerCore';
import { useI18n } from '../../i18n';
import { Alert, AlertDescription } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Spinner } from '../ui/spinner';
import { Textarea } from '../ui/textarea';
import { DialogShell } from './DialogShell';
import {
  createForkIdempotencyKey,
  createManagedLocalForkClient,
  ManagedLocalForkRequestError,
  type ManagedForkDeliveryMode,
  type ManagedForkPreviewResponse,
  type ManagedForkSubmitResponse,
  type ManagedLocalForkClient,
} from './managed-local-fork-client';

const DEFAULT_MAX_ALLOWED_BYTES = 32 * 1024;
const UTF8_ENCODER = new TextEncoder();

export interface ForkToManagedTarget {
  sessionId: string;
  workspaceCwd: string;
  displayName?: string;
  archiveState?: 'active' | 'archived';
}

export function useForkToManagedHost(options: {
  enabled: boolean;
  baseUrl?: string;
  providerStorageKey?: string;
  onBeforeOpen: () => void;
  setManagedWorkspaceId: (workspaceId: string) => void;
  setManagedSessionId: (sessionId: string) => void;
  setManagedHome: (home: boolean) => void;
  returnToChat: () => void;
}) {
  const [target, setTarget] = useState<ForkToManagedTarget | null>(null);
  const {
    enabled,
    baseUrl,
    providerStorageKey,
    onBeforeOpen,
    setManagedWorkspaceId,
    setManagedSessionId,
    setManagedHome,
    returnToChat,
  } = options;
  const openFork = useMemo(
    () =>
      enabled
        ? (next: ForkToManagedTarget) => {
            onBeforeOpen();
            setTarget(next);
          }
        : undefined,
    [enabled, onBeforeOpen],
  );
  const onClose = useCallback(() => setTarget(null), []);
  const onForked = useCallback(
    (result: ManagedForkSubmitResponse) => {
      setTarget(null);
      setManagedWorkspaceId(result.workspaceId);
      setManagedSessionId(result.sessionId);
      setManagedHome(true);
      returnToChat();
    },
    [setManagedWorkspaceId, setManagedSessionId, setManagedHome, returnToChat],
  );
  const dialogProps: ForkToManagedDialogProps = {
    open: enabled && Boolean(target),
    target: enabled ? target : null,
    baseUrl,
    providerStorageKey,
    onClose,
    onForked,
  };
  return { openFork, dialogProps };
}

export interface ForkToManagedDialogProps {
  open: boolean;
  target: ForkToManagedTarget | null;
  baseUrl?: string;
  providerStorageKey?: string;
  client?: ManagedLocalForkClient;
  onForked: (result: ManagedForkSubmitResponse) => void;
  onClose: () => void;
}

function serializedUtf8Bytes(text: string): number {
  return UTF8_ENCODER.encode(JSON.stringify(text)).byteLength;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  return `${kib >= 10 ? kib.toFixed(0) : kib.toFixed(1)} KiB`;
}

function translateForkError(
  t: (key: string, vars?: Record<string, string | number>) => string,
  error: unknown,
  fallbackKey: string,
  maxAllowedBytes = DEFAULT_MAX_ALLOWED_BYTES,
): string {
  if (error instanceof ManagedLocalForkRequestError) {
    switch (error.code) {
      case 'workspace_untrusted':
        return t('forkToManaged.errorUntrustedWorkspace');
      case 'session_not_found':
        return t('forkToManaged.errorSessionNotFound');
      case 'invalid_source_session':
        return t('forkToManaged.errorInvalidSource');
      case 'target_workspace_not_found':
      case 'target_workspace_unavailable':
        return t('forkToManaged.errorTargetUnavailable');
      case 'idempotency_conflict':
        return t('forkToManaged.errorIdempotencyConflict');
      case 'managed_service_unavailable':
      case 'managed_service_timeout':
        return t('forkToManaged.errorManagedUnavailable');
      case 'handoff_too_large':
        return t('forkToManaged.byteLimitExceeded', {
          limit: formatByteSize(maxAllowedBytes),
        });
      default:
        return error.message || t(fallbackKey);
    }
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return t(fallbackKey);
}

interface DeliveryModeOptionProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  selected: boolean;
  title: string;
  description: string;
}

const DeliveryModeOption = React.forwardRef<
  HTMLButtonElement,
  DeliveryModeOptionProps
>(function DeliveryModeOption(
  { selected, title, description, className, ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      role="radio"
      aria-checked={selected}
      className={cn(
        'flex w-full items-start gap-2.5 rounded-lg border px-3 py-2.5 text-start transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50',
        selected
          ? 'border-primary bg-primary/5 text-foreground'
          : 'border-border bg-card text-foreground hover:bg-muted/50',
        className,
      )}
      {...props}
    >
      <span
        aria-hidden="true"
        className={cn(
          'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border',
          selected ? 'border-primary bg-primary' : 'border-muted-foreground/50',
        )}
      >
        {selected ? (
          <span className="size-1.5 rounded-full bg-primary-foreground" />
        ) : null}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm font-medium leading-snug">{title}</span>
        <span className="text-xs leading-relaxed text-muted-foreground">
          {description}
        </span>
      </span>
    </button>
  );
});

export const ForkToManagedDialog = React.forwardRef<
  HTMLDivElement,
  ForkToManagedDialogProps
>(function ForkToManagedDialog(
  {
    open,
    target,
    baseUrl,
    providerStorageKey,
    client: providedClient,
    onForked,
    onClose,
  },
  ref,
) {
  const { t } = useI18n();
  const titleInputId = useId();
  const workspaceSelectId = useId();
  const promptInputId = useId();
  const deliveryModeLabelId = useId();

  const forkClient = useMemo(
    () => providedClient ?? createManagedLocalForkClient(baseUrl),
    [providedClient, baseUrl],
  );

  const [preview, setPreview] = useState<ManagedForkPreviewResponse | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | undefined>();
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState('');
  const [title, setTitle] = useState('');
  const [handoffPrompt, setHandoffPrompt] = useState('');
  const [deliveryMode, setDeliveryMode] =
    useState<ManagedForkDeliveryMode>('draft');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | undefined>();
  const [reloadNonce, setReloadNonce] = useState(0);

  // Reuse one idempotency key across retries of identical inputs, and rotate it
  // whenever the user changes the target workspace, title, prompt, or mode.
  const idempotencyRef = useRef<{ fingerprint: string; key: string } | null>(
    null,
  );
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open || !target) {
      setPreview(null);
      setLoading(false);
      setPreviewError(undefined);
      setSubmitError(undefined);
      setSubmitting(false);
      idempotencyRef.current = null;
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setPreviewError(undefined);
    setSubmitError(undefined);
    setPreview(null);
    idempotencyRef.current = null;

    void forkClient
      .preview(
        {
          sourceSessionId: target.sessionId,
          sourceWorkspace: target.workspaceCwd,
          ...(target.archiveState
            ? { sourceArchiveState: target.archiveState }
            : {}),
        },
        controller.signal,
      )
      .then((result) => {
        if (!aliveRef.current || controller.signal.aborted) return;
        setPreview(result);
        setSelectedWorkspaceId(
          result.target.matchedWorkspaceId ??
            result.target.recommendedWorkspaceId ??
            '',
        );
        setTitle(result.suggestedTitle);
        setHandoffPrompt(result.handoffPrompt);
        setDeliveryMode('draft');
      })
      .catch((error: unknown) => {
        if (!aliveRef.current || controller.signal.aborted) return;
        setPreviewError(
          translateForkError(t, error, 'forkToManaged.errorPreviewFailed'),
        );
      })
      .finally(() => {
        if (!aliveRef.current || controller.signal.aborted) return;
        setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [open, target, forkClient, reloadNonce, t]);

  const creatableWorkspaces = useMemo(
    () =>
      (preview?.target.workspaces ?? []).filter(
        (ws) => ws.state === 'active' && ws.canCreateSession,
      ),
    [preview],
  );

  const selectedWorkspace = useMemo(
    () =>
      creatableWorkspaces.find((ws) => ws.workspaceId === selectedWorkspaceId),
    [creatableWorkspaces, selectedWorkspaceId],
  );

  const maxAllowedBytes =
    preview?.stats.maxAllowedBytes ?? DEFAULT_MAX_ALLOWED_BYTES;
  const currentSerializedBytes = useMemo(
    () => serializedUtf8Bytes(handoffPrompt),
    [handoffPrompt],
  );
  const exceedsByteLimit = currentSerializedBytes > maxAllowedBytes;
  const trimmedTitle = title.trim();
  const trimmedPrompt = handoffPrompt.trim();

  const canConfirm =
    Boolean(preview) &&
    !loading &&
    !submitting &&
    Boolean(selectedWorkspace) &&
    trimmedTitle.length > 0 &&
    trimmedPrompt.length > 0 &&
    !exceedsByteLimit;

  const handleConfirm = useCallback(async () => {
    if (!target || !preview || !selectedWorkspace || !canConfirm) return;

    const fingerprint = JSON.stringify({
      sourceSessionId: target.sessionId,
      sourceWorkspace: target.workspaceCwd,
      targetWorkspaceId: selectedWorkspace.workspaceId,
      cwdRelative: selectedWorkspace.defaultCwdRelative,
      title: trimmedTitle,
      handoffPrompt: trimmedPrompt,
      deliveryMode,
    });
    if (idempotencyRef.current?.fingerprint !== fingerprint) {
      idempotencyRef.current = {
        fingerprint,
        key: createForkIdempotencyKey(),
      };
    }

    setSubmitting(true);
    setSubmitError(undefined);
    try {
      const response = await forkClient.forkToManaged({
        sourceSessionId: target.sessionId,
        sourceWorkspace: target.workspaceCwd,
        sourceArchiveState: preview.source.archiveState,
        targetWorkspaceId: selectedWorkspace.workspaceId,
        targetCwdRelative: selectedWorkspace.defaultCwdRelative || '.',
        title: trimmedTitle,
        handoffPrompt: trimmedPrompt,
        deliveryMode,
        idempotencyKey: idempotencyRef.current.key,
      });
      if (!aliveRef.current) return;
      if (response.deliveryMode === 'draft' && providerStorageKey) {
        const draftKey = getComposerDraftStorageKey(
          undefined,
          `managed:${providerStorageKey}:${response.sessionId}`,
        );
        if (draftKey) {
          try {
            localStorage.setItem(draftKey, response.handoffPrompt);
          } catch {
            // Storage may be unavailable or full; navigation still proceeds.
          }
        }
      }
      onForked(response);
    } catch (error: unknown) {
      if (!aliveRef.current) return;
      if (
        error instanceof ManagedLocalForkRequestError &&
        error.code === 'idempotency_conflict'
      ) {
        idempotencyRef.current = null;
      }
      setSubmitError(
        translateForkError(
          t,
          error,
          'forkToManaged.errorSubmitFailed',
          preview.stats.maxAllowedBytes,
        ),
      );
    } finally {
      if (aliveRef.current) {
        setSubmitting(false);
      }
    }
  }, [
    target,
    preview,
    selectedWorkspace,
    canConfirm,
    trimmedTitle,
    trimmedPrompt,
    deliveryMode,
    forkClient,
    providerStorageKey,
    onForked,
    t,
  ]);

  if (!open || !target) return null;

  const matchStatusLabel = preview
    ? preview.target.matchReason === 'exact_path'
      ? t('forkToManaged.matchExactPath')
      : preview.target.matchReason === 'display_name'
        ? t('forkToManaged.matchDisplayName')
        : preview.target.matchReason === 'default'
          ? t('forkToManaged.matchDefault')
          : t('forkToManaged.matchNone')
    : undefined;

  return (
    <DialogShell
      title={t('forkToManaged.title')}
      subtitle={t('forkToManaged.description')}
      size="lg"
      dismissible={!submitting}
      aria-busy={loading || submitting}
      onClose={onClose}
    >
      <div ref={ref} className="flex flex-col gap-3" data-web-shell-fork-dialog>
        <div
          className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs"
          data-testid="fork-readonly-notice"
        >
          <LockIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <span className="font-medium text-foreground">
              {t('forkToManaged.readOnlyNoticeTitle')}
            </span>
            <span className="mx-1.5 text-muted-foreground">·</span>
            <span className="text-muted-foreground">
              {t('forkToManaged.readOnlyNoticeBody')}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-1.5 text-xs">
          <span className="text-muted-foreground">
            {t('forkToManaged.sourceSessionLabel')}
          </span>
          <span
            className="truncate font-mono text-foreground"
            data-testid="fork-source-summary"
          >
            {preview ? preview.suggestedTitle : target.sessionId.slice(0, 12)}
            {preview?.source.gitBranch ? ` · ${preview.source.gitBranch}` : ''}
          </span>
        </div>

        {loading ? (
          <div
            className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground"
            role="status"
          >
            <Spinner className="size-4" />
            <span>{t('forkToManaged.loadingPreview')}</span>
          </div>
        ) : previewError ? (
          <Alert variant="destructive" data-testid="fork-preview-error">
            <AlertCircleIcon className="size-4" />
            <AlertDescription className="flex items-center justify-between gap-2">
              <span>{previewError}</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setReloadNonce((n) => n + 1)}
              >
                {t('forkToManaged.retryPreview')}
              </Button>
            </AlertDescription>
          </Alert>
        ) : preview ? (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <Label htmlFor={workspaceSelectId}>
                    {t('forkToManaged.targetWorkspaceLabel')}
                  </Label>
                  {matchStatusLabel ? (
                    <Badge
                      variant={
                        preview.target.matchedWorkspaceId
                          ? 'secondary'
                          : 'outline'
                      }
                      data-testid="fork-workspace-match-badge"
                    >
                      {preview.target.matchedWorkspaceId ? (
                        <CheckCircle2Icon className="size-3" />
                      ) : null}
                      {matchStatusLabel}
                    </Badge>
                  ) : null}
                </div>

                {creatableWorkspaces.length === 0 ? (
                  <Alert variant="destructive" data-testid="fork-no-workspaces">
                    <AlertCircleIcon className="size-4" />
                    <AlertDescription>
                      {t('forkToManaged.noWorkspaces')}
                    </AlertDescription>
                  </Alert>
                ) : (
                  <Select
                    value={selectedWorkspaceId}
                    onValueChange={setSelectedWorkspaceId}
                    disabled={submitting}
                  >
                    <SelectTrigger
                      id={workspaceSelectId}
                      className="w-full"
                      data-testid="fork-workspace-select"
                    >
                      <SelectValue
                        placeholder={t(
                          'forkToManaged.targetWorkspacePlaceholder',
                        )}
                      />
                    </SelectTrigger>
                    <SelectContent
                      position="popper"
                      className="z-[calc(var(--web-shell-dialog-backdrop-z-index,50)+10)]"
                    >
                      {creatableWorkspaces.map((ws) => (
                        <SelectItem key={ws.workspaceId} value={ws.workspaceId}>
                          {ws.displayName}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor={titleInputId}>
                  {t('forkToManaged.sessionTitleLabel')}
                </Label>
                <Input
                  id={titleInputId}
                  value={title}
                  maxLength={128}
                  disabled={submitting}
                  placeholder={t('forkToManaged.sessionTitlePlaceholder')}
                  onChange={(event) => setTitle(event.target.value)}
                  data-testid="fork-title-input"
                />
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor={promptInputId}>
                  {t('forkToManaged.handoffContextLabel')}
                </Label>
                <span
                  className={cn(
                    'font-mono text-xs',
                    exceedsByteLimit
                      ? 'font-medium text-destructive'
                      : 'text-muted-foreground',
                  )}
                  data-testid="fork-byte-counter"
                >
                  {t('forkToManaged.byteCounter', {
                    used: formatByteSize(currentSerializedBytes),
                    limit: formatByteSize(maxAllowedBytes),
                  })}
                </span>
              </div>

              <div
                className="flex flex-wrap gap-1.5"
                data-testid="fork-stats-badges"
              >
                <Badge variant="outline">
                  {t('forkToManaged.badgeMessages', {
                    included: preview.stats.includedMessages,
                    total: preview.stats.totalMessages,
                  })}
                </Badge>
                {preview.stats.truncated ? (
                  <Badge variant="secondary" data-testid="fork-truncated-badge">
                    {t('forkToManaged.badgeTruncated')}
                  </Badge>
                ) : null}
                {preview.stats.sourceWindowed ? (
                  <Badge variant="outline">
                    {t('forkToManaged.badgeWindowed')}
                  </Badge>
                ) : null}
                {preview.stats.redactedCount > 0 ? (
                  <Badge variant="secondary" data-testid="fork-redacted-badge">
                    <ShieldCheckIcon className="size-3" />
                    {t('forkToManaged.badgeRedacted', {
                      count: preview.stats.redactedCount,
                    })}
                  </Badge>
                ) : null}
                {preview.stats.omittedToolResults > 0 ? (
                  <Badge variant="outline">
                    {t('forkToManaged.badgeToolOutputsStripped', {
                      count: preview.stats.omittedToolResults,
                    })}
                  </Badge>
                ) : null}
              </div>

              <Textarea
                id={promptInputId}
                value={handoffPrompt}
                disabled={submitting}
                aria-invalid={exceedsByteLimit}
                rows={5}
                className="max-h-40 min-h-24 resize-y font-mono text-xs leading-relaxed"
                onChange={(event) => setHandoffPrompt(event.target.value)}
                data-testid="fork-handoff-textarea"
              />
              <p
                className={cn(
                  'text-xs',
                  exceedsByteLimit
                    ? 'text-destructive'
                    : 'text-muted-foreground',
                )}
              >
                {exceedsByteLimit
                  ? t('forkToManaged.byteLimitExceeded', {
                      limit: formatByteSize(maxAllowedBytes),
                    })
                  : t('forkToManaged.handoffContextHint')}
              </p>
            </div>

            <div className="flex flex-col gap-1.5">
              <span
                id={deliveryModeLabelId}
                className="text-sm font-medium text-foreground"
              >
                {t('forkToManaged.deliveryModeLabel')}
              </span>
              <div
                role="radiogroup"
                aria-labelledby={deliveryModeLabelId}
                className="grid gap-2 sm:grid-cols-2"
              >
                <DeliveryModeOption
                  selected={deliveryMode === 'draft'}
                  disabled={submitting}
                  title={t('forkToManaged.deliveryModeDraftTitle')}
                  description={t('forkToManaged.deliveryModeDraftDesc')}
                  onClick={() => setDeliveryMode('draft')}
                  data-testid="fork-mode-draft"
                />
                <DeliveryModeOption
                  selected={deliveryMode === 'submit'}
                  disabled={submitting}
                  title={t('forkToManaged.deliveryModeSubmitTitle')}
                  description={t('forkToManaged.deliveryModeSubmitDesc')}
                  onClick={() => setDeliveryMode('submit')}
                  data-testid="fork-mode-submit"
                />
              </div>
            </div>
          </>
        ) : null}

        {submitError ? (
          <Alert variant="destructive" data-testid="fork-submit-error">
            <AlertCircleIcon className="size-4" />
            <AlertDescription>{submitError}</AlertDescription>
          </Alert>
        ) : null}

        <div className="mt-0.5 flex flex-col-reverse gap-2 border-t border-border pt-3 sm:flex-row sm:justify-end">
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
            disabled={submitting}
          >
            {t('forkToManaged.cancel')}
          </Button>
          <Button
            type="button"
            onClick={() => void handleConfirm()}
            disabled={!canConfirm}
            data-testid="fork-to-managed-confirm"
          >
            {submitting ? (
              <>
                <Spinner className="size-3.5" />
                {t('forkToManaged.forking')}
              </>
            ) : (
              <>
                <GitForkIcon className="size-3.5" />
                {deliveryMode === 'submit'
                  ? t('forkToManaged.confirmSubmit')
                  : t('forkToManaged.confirmDraft')}
              </>
            )}
          </Button>
        </div>
      </div>
    </DialogShell>
  );
});
