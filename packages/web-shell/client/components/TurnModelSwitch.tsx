import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { ChevronDownIcon } from 'lucide-react';
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import {
  useConnection,
  useDaemonSessionOwnerGuard,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { mapSessionContextModels } from '../daemon/session/mappers';
import { useI18n } from '../i18n';
import { Button } from './ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';

const PROVIDER_MODEL_ERROR_PATTERNS = [
  /\b(?:model_not_found|not_found_error|invalid_api_key|authentication_error|permission_error|rate_limit_error|rate_limit_exceeded|insufficient_quota|billing_hard_limit_reached)\b/,
  /\b(?:invalid|incorrect|unsupported|unknown)\s+model\b/,
  /\bmodel\s+[`"'a-z0-9_.:/-]{1,100}\s+(?:(?:was|is)\s+)?(?:not found|not exist(?:s)?|does not exist)\b/,
  /\bmodels\/\S+[\s\S]{0,120}\bnot found\b/,
  /\b(?:invalid|incorrect)\s+api\s+key\b/,
  /\bapi\s+key\s+(?:not valid|is invalid|was rejected)\b/,
  /\brate limit (?:exceeded|reached)\b/,
  /\binsufficient\s+quota\b/,
  /\bquota exceeded\b/,
  /\byou (?:have )?exceeded your (?:current )?quota\b/,
  /\b(?:engine|server)\s+(?:is\s+)?(?:currently\s+)?overloaded\b/,
  /(?:^|[\s:.(])(?:(?:got\s+)?status(?:\s+code)?|http(?:\s+error)?|api\s*error|error)\s*:?\s*(?:401|402|403|404|429)\b/,
  /^\s*(?:401|402|403|404|429)\b/,
];

const LOCAL_FAILURE_TEXT =
  /^(?:disk|filesystem|file|directory|workspace|process)\b|\b(?:tool|shell|command|script|mcp|function)\b[\s\S]{0,60}\b(?:fail(?:ed|ure)?|error)\b/;

export function isModelTurnError(block: DaemonTranscriptBlock | undefined) {
  if (block?.kind !== 'error' || block.source !== 'turn_error') return false;
  if (block.errorKind) return block.errorKind === 'model_stream_interrupted';
  const text = block.text?.trim().toLowerCase() ?? '';
  if (LOCAL_FAILURE_TEXT.test(text)) return false;
  if (
    /^terminated(?:\s+\(cause:|$)/.test(text) ||
    block.code === '429' ||
    block.code === 'model_not_found' ||
    block.code === 'rate_limit_exceeded' ||
    block.code === 'insufficient_quota' ||
    (typeof block.data === 'object' &&
      block.data !== null &&
      'subscriptionQuota' in block.data &&
      !!block.data.subscriptionQuota)
  ) {
    return true;
  }
  return PROVIDER_MODEL_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

export interface RecoveryModels {
  client: Pick<
    DaemonClient,
    'sessionStatus' | 'sessionContext' | 'setSessionModel'
  >;
  models: readonly { id: string; label: string }[];
  lock: { current: boolean };
  refreshContext?: () => void;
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

export function hasRecoveryModelChoices(
  models: readonly { id: string; label: string }[] | undefined,
  currentModel: string | undefined,
): boolean {
  return Boolean(
    currentModel &&
      models?.some(({ id }) => Boolean(id) && id !== currentModel),
  );
}

export function idleRecoverySession(
  status: DaemonSessionSummary,
  sessionId: string,
  action: 'retry' | 'continue',
) {
  return (
    status.sessionId === sessionId &&
    status.hasActivePrompt === false &&
    status.pendingPromptCount === 0 &&
    !status.backgroundTurn &&
    status.hasRunningBackgroundTasks !== true &&
    !status.pendingInteractionCount &&
    (status.activeWorkState === 'idle' ||
      status.activeWorkState === 'unsupported') &&
    (action !== 'retry' || status.hasTurnError === true)
  );
}

export function TurnModelSwitch({
  validateStatus,
  client,
  models,
  lock,
  refreshContext,
  action,
  variant = 'default',
  confirmBeforeSwitch,
  onRecover,
  onErrorChange,
}: RecoveryModels & {
  action: 'retry' | 'continue';
  variant?: 'default' | 'split';
  confirmBeforeSwitch?: () => boolean;
  validateStatus?: (status: DaemonSessionSummary) => boolean;
  onRecover: () => void;
  onErrorChange?: (failed: boolean) => void;
}) {
  const { t } = useI18n();
  const { sessionId, clientId, currentModel, context } = useConnection();
  const guard = useDaemonSessionOwnerGuard();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);
  const latest = useRef(currentModel);
  const onErrorChangeRef = useRef(onErrorChange);
  useLayoutEffect(() => {
    latest.current = currentModel;
    onErrorChangeRef.current = onErrorChange;
  }, [currentModel, onErrorChange]);
  const updateFailed = (next: boolean) => {
    setFailed(next);
    onErrorChangeRef.current?.(next);
  };
  useLayoutEffect(() => {
    setPending(false);
    updateFailed(false);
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
  const triggerLabel = pending ? t('managed.model.changing') : label;
  const switchModel = async (target: string) => {
    const option = choices.find(({ id }) => id === target);
    if (lock.current || !option) return;
    const owner = guard.capture({ includeRecovery: true });
    const attempt = generation.current;
    const current = () => generation.current === attempt && owner.isCurrent();
    const display =
      option.label === target ? target : `${option.label} · ${target}`;
    if (
      !window.confirm(
        `${label}\n${t('session.recovery.switchConfirm', { model: display })}`,
      ) ||
      !current()
    )
      return;
    if (confirmBeforeSwitch && !confirmBeforeSwitch()) return;
    if (!current()) return;
    lock.current = true;
    setPending(true);
    updateFailed(false);
    try {
      const idle = async () => {
        const status = await client.sessionStatus(sessionId, clientId);
        return (
          idleRecoverySession(status, sessionId, action) &&
          (validateStatus?.(status) ?? true)
        );
      };
      const wasIdle = await idle();
      if (!current()) return;
      if (!wasIdle || latest.current !== currentModel) {
        updateFailed(true);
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
        updateFailed(true);
        return;
      }
    } catch {
      if (current()) updateFailed(true);
      return;
    } finally {
      lock.current = false;
      if (generation.current === attempt) setPending(false);
    }
    refreshContext?.();
    onRecover();
  };

  const menu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {variant === 'split' ? (
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            disabled={pending}
            aria-label={triggerLabel}
            title={triggerLabel}
            data-testid="turn-model-switch-trigger"
            className="-ms-px rounded-s-none focus-visible:z-10 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
          >
            <ChevronDownIcon className="size-3.5" aria-hidden="true" />
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pending}
            aria-label={triggerLabel}
            data-testid="turn-model-switch-trigger"
            className="max-w-full whitespace-normal pointer-coarse:min-h-[44px]"
          >
            <span>{triggerLabel}</span>
            <ChevronDownIcon
              className="size-3.5 text-muted-foreground"
              aria-hidden="true"
            />
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={variant === 'split' ? 'end' : 'start'}
        collisionPadding={8}
        className="w-auto min-w-44 max-w-[calc(100vw-2rem)]"
      >
        <DropdownMenuLabel>{label}</DropdownMenuLabel>
        {choices.map(({ id, label: modelLabel }) => (
          <DropdownMenuItem
            key={id}
            onSelect={() => void switchModel(id)}
            className="pointer-coarse:min-h-[44px] [overflow-wrap:anywhere]"
          >
            {modelLabel === id ? id : `${modelLabel} · ${id}`}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  if (variant === 'split') return menu;

  return (
    <div className="max-w-full">
      {menu}
      {failed && (
        <p role="alert" className="mt-1 text-sm text-destructive">
          {t('managed.model.busy')}
        </p>
      )}
    </div>
  );
}
