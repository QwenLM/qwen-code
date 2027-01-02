import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AlertCircleIcon, AlertTriangleIcon } from 'lucide-react';
import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Spinner } from '../ui/spinner';
import type { ManagedExternalReattachResult } from './managed-agent-provider';
import { useManagedRecoveryText } from './managed-recovery-messages';
import { managedRequestId } from './managed-session-storage';
import {
  classifyExternalReattachError,
  EXTERNAL_REATTACH_REASON_MAX_LENGTH,
  normalizeExternalReattachReason,
  validateExternalReattachReason,
  type ExternalReattachErrorInfo,
} from './external-reattach-recovery';

export interface ConfirmExternalReattachRequest {
  readonly idempotencyKey: string;
  readonly reason?: string;
  readonly requestId: string;
  readonly signal?: AbortSignal;
}

export interface ConfirmExternalReattachDialogProps {
  readonly open: boolean;
  readonly sessionId: string;
  readonly interactive: boolean;
  readonly closing?: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onConfirm: (
    request: ConfirmExternalReattachRequest,
  ) => Promise<ManagedExternalReattachResult>;
  readonly onConfirmed: (result: ManagedExternalReattachResult) => void;
  readonly onConflictRefresh?: () => void;
  readonly onSessionEnded?: () => void;
  readonly onCloseAutoFocus?: (event: Event) => void;
}

interface PendingIdempotencyState {
  readonly sessionId: string;
  readonly normalizedReason: string | undefined;
  readonly key: string;
}

export const EXTERNAL_REATTACH_CONFIRM_TIMEOUT_MS = 30_000;

const CONFIRM_TIMEOUT_ERROR: ExternalReattachErrorInfo = {
  messageKey: 'managed.recovery.externalReattach.error.unconfirmed',
  retryable: true,
  shouldRefreshRecovery: false,
  clearIdempotencyKey: false,
};

export function ConfirmExternalReattachDialog({
  open,
  sessionId,
  interactive,
  closing = false,
  onOpenChange,
  onConfirm,
  onConfirmed,
  onConflictRefresh,
  onSessionEnded,
  onCloseAutoFocus,
}: ConfirmExternalReattachDialogProps) {
  const recoveryText = useManagedRecoveryText();
  const reasonId = useId();
  const hintId = useId();
  const validationErrorId = useId();

  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<
    ExternalReattachErrorInfo | undefined
  >();

  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingKeyRef = useRef<PendingIdempotencyState | undefined>(undefined);
  const clearConfirmTimeout = useCallback(() => {
    if (timeoutRef.current !== null) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      clearConfirmTimeout();
    };
  }, [clearConfirmTimeout]);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    clearConfirmTimeout();
    submittingRef.current = false;
    pendingKeyRef.current = undefined;
    setSubmitting(false);
    setReason('');
    setSubmitError(undefined);
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      clearConfirmTimeout();
      submittingRef.current = false;
      pendingKeyRef.current = undefined;
    };
  }, [clearConfirmTimeout, sessionId]);

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      clearConfirmTimeout();
      submittingRef.current = false;
      pendingKeyRef.current = undefined;
      setSubmitting(false);
      setReason('');
      setSubmitError(undefined);
    }
  }, [clearConfirmTimeout, open]);

  useEffect(() => {
    if (!open) return;
    // Radix dismisses on document capture and prevents native IME cancellation.
    // Mask Escape only while composing so IME users do not dismiss the dialog.
    const preserveImeEscape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        (!event.isComposing && event.keyCode !== 229)
      ) {
        return;
      }
      Object.defineProperty(event, 'key', {
        configurable: true,
        value: 'Process',
      });
      document.addEventListener(
        'keydown',
        (currentEvent) => {
          if (currentEvent === event) Reflect.deleteProperty(event, 'key');
        },
        { capture: true, once: true },
      );
    };
    window.addEventListener('keydown', preserveImeEscape, { capture: true });
    return () =>
      window.removeEventListener('keydown', preserveImeEscape, {
        capture: true,
      });
  }, [open]);

  const validationError = validateExternalReattachReason(reason);
  const trimmedLength = reason.trim().length;
  const nonRetryableError = submitError !== undefined && !submitError.retryable;

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen && submittingRef.current) return;
      onOpenChange(nextOpen);
    },
    [onOpenChange],
  );

  const handleReasonChange = useCallback((nextValue: string) => {
    setReason(nextValue);
    setSubmitError((current) => {
      if (!current) return current;
      if (
        current.code === 'idempotency_conflict' ||
        current.code === 'invalid_request' ||
        current.status === 400
      ) {
        return undefined;
      }
      return current;
    });
  }, []);

  const handleConfirm = useCallback(async () => {
    if (submittingRef.current || !interactive) return;
    if (validateExternalReattachReason(reason)) return;
    if (submitError && !submitError.retryable) return;

    const normalizedReason = normalizeExternalReattachReason(reason);
    let idempotencyKey: string;
    if (
      pendingKeyRef.current &&
      pendingKeyRef.current.sessionId === sessionId &&
      pendingKeyRef.current.normalizedReason === normalizedReason
    ) {
      idempotencyKey = pendingKeyRef.current.key;
    } else {
      idempotencyKey = managedRequestId();
      pendingKeyRef.current = {
        sessionId,
        normalizedReason,
        key: idempotencyKey,
      };
    }

    const abort = new AbortController();
    abortRef.current?.abort();
    abortRef.current = abort;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(undefined);
    const timeoutId = setTimeout(() => {
      if (timeoutRef.current === timeoutId) timeoutRef.current = null;
      if (!mountedRef.current || abort.signal.aborted) return;
      abort.abort();
      if (abortRef.current === abort) abortRef.current = null;
      submittingRef.current = false;
      setSubmitting(false);
      setSubmitError(CONFIRM_TIMEOUT_ERROR);
    }, EXTERNAL_REATTACH_CONFIRM_TIMEOUT_MS);
    timeoutRef.current = timeoutId;

    try {
      const result = await onConfirm({
        idempotencyKey,
        ...(normalizedReason !== undefined ? { reason: normalizedReason } : {}),
        requestId: managedRequestId(),
        signal: abort.signal,
      });
      if (timeoutRef.current === timeoutId) {
        clearTimeout(timeoutId);
        timeoutRef.current = null;
      }
      if (!mountedRef.current || abort.signal.aborted) return;
      pendingKeyRef.current = undefined;
      submittingRef.current = false;
      setSubmitting(false);
      onConfirmed(result);
    } catch (error) {
      if (timeoutRef.current === timeoutId) {
        clearTimeout(timeoutId);
        timeoutRef.current = null;
      }
      if (!mountedRef.current || abort.signal.aborted) return;
      const classified = classifyExternalReattachError(error);
      if (classified.clearIdempotencyKey) {
        pendingKeyRef.current = undefined;
      }
      submittingRef.current = false;
      setSubmitting(false);
      setSubmitError(classified);
      if (classified.code === 'session_not_active') {
        onSessionEnded?.();
      }
      if (classified.shouldRefreshRecovery) {
        onConflictRefresh?.();
      }
    } finally {
      if (timeoutRef.current === timeoutId) {
        clearTimeout(timeoutId);
        timeoutRef.current = null;
      }
      if (abortRef.current === abort) {
        abortRef.current = null;
      }
    }
  }, [
    interactive,
    onConfirm,
    onConfirmed,
    onConflictRefresh,
    onSessionEnded,
    reason,
    sessionId,
    submitError,
  ]);

  const errorMetaParts = submitError
    ? [
        submitError.status !== undefined
          ? `HTTP ${submitError.status}`
          : undefined,
        submitError.code,
        submitError.requestId
          ? `Request ID: ${submitError.requestId}`
          : undefined,
      ].filter(Boolean)
    : [];

  const normalizedReason = normalizeExternalReattachReason(reason);
  const reusesPendingKey = Boolean(
    pendingKeyRef.current &&
      pendingKeyRef.current.sessionId === sessionId &&
      pendingKeyRef.current.normalizedReason === normalizedReason,
  );
  const timeoutRequestChanged =
    submitError?.messageKey ===
      'managed.recovery.externalReattach.error.unconfirmed' &&
    !reusesPendingKey;
  const displayedErrorKey =
    submitError?.messageKey ===
      'managed.recovery.externalReattach.error.unconfirmed' &&
    timeoutRequestChanged
      ? 'managed.recovery.externalReattach.error.unconfirmedChanged'
      : submitError?.messageKey;

  const confirmDisabled =
    submitting || !interactive || Boolean(validationError) || nonRetryableError;

  const confirmLabel = submitting
    ? recoveryText('managed.recovery.externalReattach.submitting')
    : submitError?.retryable && !timeoutRequestChanged
      ? recoveryText('managed.recovery.externalReattach.retry')
      : recoveryText(
          closing
            ? 'managed.recovery.externalReattach.confirmClosing'
            : 'managed.recovery.externalReattach.confirm',
        );

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        showCloseButton={!submitting}
        data-web-shell-external-reattach-dialog
        className="sm:max-w-md"
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={(event) => {
          if (submittingRef.current) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (submittingRef.current) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (submittingRef.current) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {recoveryText(
              closing
                ? 'managed.recovery.externalReattach.actionClosing'
                : 'managed.recovery.externalReattach.dialogTitle',
            )}
          </DialogTitle>
          <DialogDescription>
            {recoveryText(
              'managed.recovery.externalReattach.dialogDescription',
            )}
          </DialogDescription>
        </DialogHeader>

        <div
          className="flex items-start gap-2.5 rounded-lg border border-[color-mix(in_srgb,var(--warning-color)_45%,var(--border))] bg-[var(--warning-bg)] px-3 py-2.5 text-sm text-foreground"
          data-web-shell-external-reattach-warning
        >
          <AlertTriangleIcon
            className="mt-0.5 size-4 shrink-0 text-[var(--warning-color)]"
            aria-hidden="true"
          />
          <p className="min-w-0 leading-relaxed">
            {recoveryText('managed.recovery.externalReattach.riskWarning')}
          </p>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor={reasonId}>
              {recoveryText('managed.recovery.externalReattach.reasonLabel')}
            </Label>
            <span
              className={`text-xs tabular-nums ${
                trimmedLength > EXTERNAL_REATTACH_REASON_MAX_LENGTH
                  ? 'text-destructive font-medium'
                  : 'text-muted-foreground'
              }`}
              data-web-shell-external-reattach-reason-count
            >
              {trimmedLength} / {EXTERNAL_REATTACH_REASON_MAX_LENGTH}
            </span>
          </div>
          <Input
            id={reasonId}
            type="text"
            value={reason}
            disabled={submitting}
            placeholder={recoveryText(
              'managed.recovery.externalReattach.reasonPlaceholder',
            )}
            aria-invalid={Boolean(validationError)}
            aria-describedby={
              validationError ? `${hintId} ${validationErrorId}` : hintId
            }
            data-web-shell-external-reattach-reason
            onChange={(event) => handleReasonChange(event.target.value)}
          />
          <p id={hintId} className="text-xs text-muted-foreground">
            {recoveryText('managed.recovery.externalReattach.reasonHint')}
          </p>
          {validationError && (
            <p
              id={validationErrorId}
              role="alert"
              className="text-xs text-destructive"
              data-web-shell-external-reattach-validation-error
            >
              {recoveryText(
                validationError === 'too_long'
                  ? 'managed.recovery.externalReattach.reasonTooLong'
                  : 'managed.recovery.externalReattach.reasonInvalidChars',
              )}
            </p>
          )}
        </div>

        {submitError && (
          <Alert
            variant="destructive"
            data-web-shell-external-reattach-error
            data-error-code={submitError.code ?? ''}
          >
            <AlertCircleIcon aria-hidden="true" />
            <AlertDescription className="flex flex-col gap-1">
              <span>
                {displayedErrorKey ? recoveryText(displayedErrorKey) : null}
              </span>
              {errorMetaParts.length > 0 && (
                <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-xs text-destructive/80">
                  {errorMetaParts.map((part, index) => (
                    <span
                      key={part}
                      className="inline-flex items-center gap-1.5 [overflow-wrap:anywhere]"
                    >
                      {index > 0 && <span aria-hidden="true">·</span>}
                      <span>{part}</span>
                    </span>
                  ))}
                </span>
              )}
            </AlertDescription>
          </Alert>
        )}

        <DialogFooter className="gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            onClick={() => handleOpenChange(false)}
          >
            {recoveryText(
              nonRetryableError
                ? 'managed.recovery.externalReattach.close'
                : 'managed.recovery.externalReattach.cancel',
            )}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={confirmDisabled}
            data-web-shell-external-reattach-confirm
            onClick={() => void handleConfirm()}
          >
            {submitting && <Spinner aria-hidden="true" />}
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
