import type {
  DaemonClient,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import {
  useConnection,
  useDaemonSessionOwnerGuard,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { mapSessionContextModels } from '../daemon/session/mappers';
import { useI18n } from '../i18n';
import { Select, SelectContent, SelectItem, SelectTrigger } from './ui/select';

export function isModelTurnError(block: DaemonTranscriptBlock | undefined) {
  if (block?.kind !== 'error' || block.source !== 'turn_error') return false;
  if (block.errorKind) return block.errorKind === 'model_stream_interrupted';
  return (
    block.text?.trim().toLowerCase() === 'terminated' ||
    block.code === '429' ||
    block.code === 'model_not_found' ||
    block.code === 'rate_limit_exceeded' ||
    block.code === 'insufficient_quota' ||
    (typeof block.data === 'object' &&
      block.data !== null &&
      'subscriptionQuota' in block.data &&
      !!block.data.subscriptionQuota)
  );
}

export interface RecoveryModels {
  client: Pick<
    DaemonClient,
    'sessionStatus' | 'sessionContext' | 'setSessionModel'
  >;
  models: readonly { id: string; label: string }[];
  lock: { current: boolean };
}

export function withModelRetry(
  tail: ReactNode,
  error: DaemonTranscriptBlock | undefined,
  recovery: RecoveryModels | undefined,
  retry: () => void,
) {
  if (!recovery || !error || !isModelTurnError(error)) return tail;
  return (
    <>
      <TurnModelSwitch
        key={error.id}
        {...recovery}
        action="retry"
        onRecover={retry}
      />
      {tail}
    </>
  );
}

export function TurnModelSwitch({
  client,
  models,
  lock,
  action,
  onRecover,
}: RecoveryModels & {
  action: 'retry' | 'continue';
  onRecover: () => void;
}) {
  const { t } = useI18n();
  const { sessionId, clientId, currentModel, context } = useConnection();
  const guard = useDaemonSessionOwnerGuard();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);
  const latest = useRef(currentModel);
  useLayoutEffect(() => {
    latest.current = currentModel;
  }, [currentModel]);
  useLayoutEffect(() => {
    setPending(false);
    setFailed(false);
    const next = generation.current + 1;
    return () => {
      generation.current = next;
    };
  }, [client, sessionId, clientId]);

  const choices = models.filter(({ id }) => id && id !== currentModel);
  if (!sessionId || !currentModel || !choices.length) return null;
  const label = t(
    action === 'retry'
      ? 'session.recovery.switchRetry'
      : 'session.recovery.switchContinue',
  );
  const switchModel = async (target: string) => {
    if (lock.current || !choices.some(({ id }) => id === target)) return;
    const owner = guard.capture({ includeRecovery: true });
    const attempt = generation.current;
    const current = () => generation.current === attempt && owner.isCurrent();
    if (
      !window.confirm(
        `${label}\n${t('session.recovery.switchConfirm', { model: target })}`,
      ) ||
      !current()
    )
      return;
    lock.current = true;
    setPending(true);
    setFailed(false);
    try {
      const idle = async () => {
        const status = await client.sessionStatus(sessionId, clientId);
        return (
          status.sessionId === sessionId &&
          status.hasActivePrompt === false &&
          status.pendingPromptCount === 0 &&
          !status.backgroundTurn &&
          !status.pendingInteractionCount &&
          status.activeWorkState === 'idle' &&
          (action !== 'retry' || status.hasTurnError === true)
        );
      };
      const wasIdle = await idle();
      if (!current()) return;
      if (!wasIdle || latest.current !== currentModel) {
        setFailed(true);
        return;
      }
      await client.setSessionModel(sessionId, target, clientId, {
        persistDefault: false,
      });
      if (!current()) return;
      const [fresh, ready] = await Promise.all([
        client.sessionContext(sessionId, clientId),
        idle(),
      ]);
      if (!current()) return;
      if (
        !ready ||
        fresh.sessionId !== sessionId ||
        mapSessionContextModels(fresh)?.currentModel !== target ||
        (latest.current !== currentModel && latest.current !== target) ||
        (action === 'continue' &&
          (!fresh.recovery?.canContinue ||
            fresh.recovery.kind !== context?.recovery?.kind ||
            fresh.recovery.cancellationConfirmationId !==
              context?.recovery?.cancellationConfirmationId))
      ) {
        setFailed(true);
        return;
      }
    } catch {
      if (current()) setFailed(true);
      return;
    } finally {
      lock.current = false;
      if (generation.current === attempt) setPending(false);
    }
    onRecover();
  };

  return (
    <div className="max-w-full py-1">
      <Select
        value=""
        disabled={pending}
        onValueChange={(id) => void switchModel(id)}
      >
        <SelectTrigger
          className="min-h-11 max-w-full whitespace-normal"
          aria-label={label}
        >
          {pending ? t('managed.model.changing') : label}
        </SelectTrigger>
        <SelectContent position="popper" className="max-w-[calc(100vw-2rem)]">
          {choices.map(({ id, label }) => (
            <SelectItem
              key={id}
              value={id}
              className="min-h-11 [overflow-wrap:anywhere]"
            >
              {label === id ? id : `${label} · ${id}`}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          {t('session.recovery.switchFailed')}
        </p>
      )}
    </div>
  );
}
