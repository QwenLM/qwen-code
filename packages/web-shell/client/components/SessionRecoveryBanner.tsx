import { isDaemonTurnError } from '@qwen-code/sdk/daemon';
import { useEffect, useRef, useState } from 'react';
import {
  useActions,
  useConnection,
  useDaemonSessionOwnerGuard,
  useStreamingState,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../i18n';
import { Button } from './ui/button';
import {
  hasRecoveryModelChoices,
  TurnModelSwitch,
  type RecoveryModels,
} from './TurnModelSwitch';

interface SessionRecoveryProps {
  blocked?: boolean;
  recoveryModels?: RecoveryModels;
  recoveryLock?: { current: boolean };
}

export function SessionRecoveryBanner(props: SessionRecoveryProps) {
  const { t } = useI18n();
  return useSessionRecovery({ ...props, t })?.banner ?? null;
}

export function useSessionRecovery({
  blocked = false,
  recoveryModels,
  recoveryLock,
  t,
}: SessionRecoveryProps & { t: ReturnType<typeof useI18n>['t'] }) {
  const connection = useConnection();
  const actions = useActions();
  const ownerGuard = useDaemonSessionOwnerGuard();
  const streamingState = useStreamingState();
  const pendingRef = useRef<ReturnType<typeof ownerGuard.capture> | null>(null);
  const [pending, setPending] = useState(false);
  const [failedOwner, setFailedOwner] = useState<ReturnType<
    typeof ownerGuard.capture
  > | null>(null);
  const [switchFailed, setSwitchFailed] = useState(false);
  const failed = failedOwner?.isCurrent() === true;
  const recovery = connection.context?.recovery;
  const lock = recoveryLock ?? recoveryModels?.lock;
  const showModelSwitch = Boolean(
    recoveryModels &&
      lock &&
      !pending &&
      recovery?.canContinue &&
      (recovery.kind === 'interrupted_prompt' ||
        recovery.kind === 'interrupted_turn') &&
      hasRecoveryModelChoices(recoveryModels.models, connection.currentModel),
  );

  useEffect(() => {
    pendingRef.current = null;
    setPending(false);
    setFailedOwner(null);
    setSwitchFailed(false);
  }, [connection.sessionId, connection.workspaceCwd]);

  useEffect(() => {
    if (streamingState !== 'idle') {
      setFailedOwner(null);
      setSwitchFailed(false);
    }
  }, [streamingState]);

  useEffect(() => {
    if (!showModelSwitch) setSwitchFailed(false);
  }, [showModelSwitch]);

  if (
    blocked ||
    connection.status !== 'connected' ||
    connection.loadingTranscript ||
    connection.catchingUp ||
    !connection.sessionId ||
    connection.context?.sessionId !== connection.sessionId ||
    streamingState !== 'idle' ||
    (!failed &&
      (!recovery ||
        recovery.kind === 'clean' ||
        (!recovery.canContinue && recovery.kind !== 'degraded_history')))
  ) {
    return null;
  }

  const confirmCancellation = recovery?.cancellationConfirmationId;
  const confirmCancellationNow = () => {
    const confirmationOwner = ownerGuard.capture({ includeRecovery: true });
    return (
      window.confirm(t('session.recovery.confirmCancellation')) &&
      confirmationOwner.isCurrent()
    );
  };
  const continueSession = async (cancellationConfirmed = false) => {
    if (pendingRef.current || lock?.current) return;
    if (
      confirmCancellation &&
      !cancellationConfirmed &&
      !confirmCancellationNow()
    )
      return;
    const owner = ownerGuard.capture();
    pendingRef.current = owner;
    if (lock) lock.current = true;
    setPending(true);
    setFailedOwner(null);
    setSwitchFailed(false);
    try {
      await actions.continueSession(
        confirmCancellation ? { confirmCancellation } : undefined,
      );
    } catch (error) {
      if (isDaemonTurnError(error)) return;
      if (owner.isCurrent()) {
        setFailedOwner(ownerGuard.capture({ includeRecovery: true }));
      }
    } finally {
      if (lock) lock.current = false;
      if (pendingRef.current === owner) {
        pendingRef.current = null;
        setPending(false);
      }
    }
  };

  const continueAction = recovery?.canContinue
    ? {
        label: t(
          pending
            ? 'session.recovery.continuing'
            : confirmCancellation
              ? 'session.recovery.confirmContinue'
              : 'session.recovery.continue',
        ),
        pending,
        onClick: () => void continueSession(),
      }
    : undefined;
  const banner = (
    <div
      className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted px-3 py-2 text-sm text-foreground"
      role="status"
      data-testid="session-recovery-banner"
    >
      <div className="min-w-[12rem] flex-1">
        {recovery && recovery.kind !== 'clean' && (
          <p>{t(`session.recovery.${recovery.kind}`)}</p>
        )}
        {recovery?.cancellationConfirmationId && (
          <p>{t('session.recovery.unknownCancellation')}</p>
        )}
        {failed && <p role="alert">{t('session.recovery.failed')}</p>}
        {switchFailed && (
          <p role="alert" className="text-sm text-destructive">
            {t('managed.model.busy')}
          </p>
        )}
      </div>
      {continueAction && (
        <div
          className="inline-flex shrink-0 items-stretch"
          data-testid="session-recovery-actions"
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pending}
            className={
              showModelSwitch
                ? 'rounded-e-none focus-visible:z-10 pointer-coarse:min-h-[44px]'
                : 'pointer-coarse:min-h-[44px]'
            }
            onClick={continueAction.onClick}
          >
            {continueAction.label}
          </Button>
          {showModelSwitch && recoveryModels && lock && (
            <TurnModelSwitch
              {...recoveryModels}
              lock={lock}
              action="continue"
              variant="split"
              confirmBeforeSwitch={
                confirmCancellation ? confirmCancellationNow : undefined
              }
              onRecover={() => void continueSession(true)}
              onErrorChange={setSwitchFailed}
            />
          )}
        </div>
      )}
    </div>
  );
  return { banner, continueAction };
}
