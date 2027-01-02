import { useCallback, useEffect, useRef, useState } from 'react';
import { CircleCheckIcon, RotateCcwIcon, XIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Alert, AlertAction, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import type {
  ManagedExternalReattachResult,
  ManagedSessionRecovery,
} from './managed-agent-provider';
import { useManagedRecoveryText } from './managed-recovery-messages';
import {
  ConfirmExternalReattachDialog,
  type ConfirmExternalReattachRequest,
} from './ConfirmExternalReattachDialog';

export interface ManagedExternalReattachBannerProps {
  readonly sessionId: string | undefined;
  readonly recovery: ManagedSessionRecovery | undefined;
  readonly interactive: boolean;
  readonly onConfirmReattach?: (
    request: ConfirmExternalReattachRequest,
  ) => Promise<ManagedExternalReattachResult>;
  readonly onRefreshRecovery: () => Promise<void>;
  readonly onReattachConfirmed?: () => void;
  readonly onReattachRejected?: () => void;
  readonly onSessionEnded?: () => void;
  readonly onFocusFallback?: () => void;
  readonly runningTurnKey?: string;
  readonly className?: string;
}

interface SuccessNoticeState {
  readonly sessionId: string;
  readonly state: ManagedExternalReattachResult['state'];
  readonly runningTurnKey?: string;
  readonly closing: boolean;
}

export function ManagedExternalReattachBanner({
  sessionId,
  recovery,
  interactive,
  onConfirmReattach,
  onRefreshRecovery,
  onReattachConfirmed,
  onReattachRejected,
  onSessionEnded,
  onFocusFallback,
  runningTurnKey,
  className,
}: ManagedExternalReattachBannerProps) {
  const recoveryText = useManagedRecoveryText();
  const [dialogSessionId, setDialogSessionId] = useState<string | undefined>();
  const [successNotice, setSuccessNotice] = useState<
    SuccessNoticeState | undefined
  >();
  // Whether the dialog was opened on a Session that was already closing.
  const closingRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const successCloseRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setDialogSessionId((current) =>
      current === sessionId ? current : undefined,
    );
    setSuccessNotice((current) =>
      current && current.sessionId === sessionId ? current : undefined,
    );
  }, [sessionId]);

  const dialogOpen = Boolean(sessionId && dialogSessionId === sessionId);
  const canConfirmReattach = Boolean(
    sessionId &&
      onConfirmReattach &&
      recovery?.actions?.confirmReattach === true,
  );
  const sessionClosed = recovery?.reasonCode === 'session_not_active';
  useEffect(() => {
    if (canConfirmReattach || sessionClosed) {
      setSuccessNotice((current) =>
        current?.closing && !canConfirmReattach ? current : undefined,
      );
    }
  }, [canConfirmReattach, sessionClosed]);
  useEffect(() => {
    if (
      successNotice &&
      runningTurnKey !== undefined &&
      runningTurnKey !== successNotice.runningTurnKey
    ) {
      setSuccessNotice(undefined);
    }
  }, [runningTurnKey, successNotice]);
  const visibleSuccess =
    successNotice &&
    !canConfirmReattach &&
    (!sessionClosed || successNotice.closing) &&
    successNotice.sessionId === sessionId
      ? successNotice
      : undefined;

  const handleDialogOpenChange = useCallback(
    (nextOpen: boolean) => {
      setDialogSessionId(nextOpen ? sessionId : undefined);
    },
    [sessionId],
  );

  const handleConfirmed = useCallback(
    (result: ManagedExternalReattachResult) => {
      setDialogSessionId(undefined);
      setSuccessNotice({
        sessionId: result.sessionId,
        state: result.state,
        runningTurnKey,
        closing: closingRef.current,
      });
      onReattachConfirmed?.();
      void onRefreshRecovery();
    },
    [onReattachConfirmed, onRefreshRecovery, runningTurnKey],
  );

  const handleConflictRefresh = useCallback(() => {
    onReattachRejected?.();
    void onRefreshRecovery();
  }, [onReattachRejected, onRefreshRecovery]);

  const handleCloseAutoFocus = useCallback(
    (event: Event) => {
      const trigger = triggerRef.current;
      if (trigger?.isConnected && !trigger.disabled) {
        event.preventDefault();
        trigger.focus();
        return;
      }
      const successClose = successCloseRef.current;
      if (successClose?.isConnected) {
        event.preventDefault();
        successClose.focus();
        return;
      }
      if (onFocusFallback) {
        event.preventDefault();
        onFocusFallback();
      }
    },
    [onFocusFallback],
  );

  if (!canConfirmReattach && !dialogOpen && !visibleSuccess) {
    return null;
  }

  return (
    <div
      className={cn(
        '@container flex flex-col gap-2 max-sm:gap-0 [@media(max-height:520px)]:gap-0',
        className,
      )}
      data-web-shell-external-reattach-container
    >
      {visibleSuccess && (
        <Alert
          variant="success"
          role="status"
          data-web-shell-external-reattach-success
        >
          <CircleCheckIcon aria-hidden="true" />
          <AlertDescription>
            {recoveryText(
              visibleSuccess.closing
                ? 'managed.recovery.externalReattach.successClosing'
                : visibleSuccess.state === 'already_clear'
                  ? 'managed.recovery.externalReattach.successAlreadyClear'
                  : 'managed.recovery.externalReattach.successReattached',
            )}
          </AlertDescription>
          <AlertAction>
            <Button
              ref={successCloseRef}
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={recoveryText(
                'managed.recovery.externalReattach.close',
              )}
              title={recoveryText('managed.recovery.externalReattach.close')}
              onClick={() => setSuccessNotice(undefined)}
            >
              <XIcon aria-hidden="true" />
            </Button>
          </AlertAction>
        </Alert>
      )}

      {canConfirmReattach && (
        <section
          aria-label={recoveryText(
            'managed.recovery.externalReattach.bannerTitle',
          )}
          data-web-shell-external-reattach-banner
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-[color-mix(in_srgb,var(--warning-color)_45%,var(--border))] bg-[var(--warning-bg)] px-3 py-2 text-sm text-foreground @max-[40rem]:gap-1 @max-[40rem]:py-1 [@media(max-height:520px)]:gap-1 [@media(max-height:520px)]:py-1"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2 [@media(max-height:520px)]:hidden">
            <RotateCcwIcon
              className="mt-0.5 size-4 shrink-0 text-[var(--warning-color)]"
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <p className="font-medium leading-snug text-foreground">
                {recoveryText('managed.recovery.externalReattach.bannerTitle')}
              </p>
              <p className="text-xs leading-relaxed text-muted-foreground @max-[40rem]:hidden [@media(max-height:520px)]:hidden">
                {recoveryText(
                  sessionClosed
                    ? 'managed.recovery.externalReattach.bannerDescriptionClosing'
                    : 'managed.recovery.externalReattach.bannerDescription',
                )}
              </p>
            </div>
          </div>
          <Button
            ref={triggerRef}
            type="button"
            variant="outline"
            size="sm"
            disabled={!interactive}
            className="h-auto min-h-7 shrink-0 whitespace-normal py-1 text-center leading-snug @max-[40rem]:w-full"
            data-web-shell-external-reattach-trigger
            onClick={() => {
              closingRef.current = sessionClosed;
              setSuccessNotice(undefined);
              setDialogSessionId(sessionId);
            }}
          >
            {recoveryText(
              sessionClosed
                ? 'managed.recovery.externalReattach.actionClosing'
                : 'managed.recovery.externalReattach.action',
            )}
          </Button>
        </section>
      )}

      {sessionId && onConfirmReattach && (
        <ConfirmExternalReattachDialog
          open={dialogOpen}
          sessionId={sessionId}
          interactive={interactive && canConfirmReattach}
          closing={sessionClosed}
          onOpenChange={handleDialogOpenChange}
          onConfirm={onConfirmReattach}
          onConfirmed={handleConfirmed}
          onConflictRefresh={handleConflictRefresh}
          onSessionEnded={onSessionEnded}
          onCloseAutoFocus={handleCloseAutoFocus}
        />
      )}
    </div>
  );
}
