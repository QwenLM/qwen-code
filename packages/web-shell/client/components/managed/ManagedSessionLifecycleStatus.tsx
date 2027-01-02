/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import pageStyles from './ManagedSessionsPage.module.css';
import {
  canRetryManagedLifecycleOperation,
  managedSessionDisplayLifecycleState,
  type ManagedAgentSessionSummary,
  type ManagedLifecycleDisplayInput,
} from './managed-agent-provider';
import type { ManagedLifecycleState } from './use-managed-session-lifecycle';

type Translate = (key: string) => string;

export function fallbackLifecycleStateFromSummary(
  summary?: ManagedAgentSessionSummary,
): ManagedLifecycleState | undefined {
  if (
    !summary ||
    (summary.lifecycleStatus !== 'closing' &&
      summary.lifecycleStatus !== 'deleting')
  ) {
    return undefined;
  }
  const op = summary.lifecycleOperation;
  if (
    op &&
    op.status !== 'completed' &&
    (op.type === 'close' || op.type === 'delete')
  ) {
    return {
      action: op.type,
      kind: op.type,
      status: op.status,
      busy: op.status === 'pending' || op.status === 'running',
      canConfirm: false,
      code: op.failureCode ?? undefined,
    };
  }
  const action = summary.lifecycleStatus === 'deleting' ? 'delete' : 'close';
  return {
    action,
    kind: action,
    status: 'running',
    busy: true,
    canConfirm: false,
  };
}

export function lifecycleCodeText(code: string, t: Translate): string {
  if (code === 'turn_active') return t('managed.lifecycle.stopFirst');
  if (code === 'storage_unavailable')
    return t('managed.lifecycle.storageUnavailable');
  if (code === 'workspace_busy')
    return `${t('managed.lifecycle.workspaceBusy')} (${code})`;
  return code;
}

export function managedSessionStateLabel(
  summary: ManagedAgentSessionSummary,
  lifecycleState: ManagedLifecycleDisplayInput | undefined,
  t: Translate,
): string {
  const displayLifecycle = managedSessionDisplayLifecycleState(
    summary,
    lifecycleState,
  );
  return t(
    displayLifecycle
      ? `managed.sessionState.${displayLifecycle}`
      : `managed.phase.${summary.phase}`,
  );
}

export function lifecycleBannerTitle(
  state: ManagedLifecycleState,
  t: Translate,
) {
  const kind =
    state.kind ?? (state.action === 'close_archive' ? 'close' : state.action);
  if (state.status === 'failed') {
    if (kind === 'close') return t('managed.lifecycle.closeFailed');
    if (kind === 'delete') return t('managed.lifecycle.deleteFailed');
    return `${t(`managed.lifecycle.${state.action}`)}: ${t('managed.lifecycle.failed')}`;
  }
  if (state.status === 'unconfirmed') {
    return `${t(`managed.lifecycle.${state.action}`)}: ${t('managed.lifecycle.unconfirmed')}`;
  }
  if (kind === 'close') return t('managed.lifecycle.closingInProgress');
  if (kind === 'delete') return t('managed.lifecycle.deletingInProgress');
  return `${t(`managed.lifecycle.${state.action}`)}: ${t(`managed.lifecycle.${state.status}`)}`;
}

export function ManagedSessionLifecycleStatusBanner({
  state,
  summary,
  interactive,
  onCancel,
  onConfirm,
}: {
  readonly state: ManagedLifecycleState;
  readonly summary?: ManagedAgentSessionSummary;
  readonly interactive: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      role={state.status === 'failed' ? 'alert' : 'status'}
      data-managed-lifecycle-status={state.status}
      data-managed-lifecycle-action={state.action}
      className={`${pageStyles.sessionNoticeBand} my-1 flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs ${
        state.status === 'failed'
          ? 'border-destructive/40 bg-destructive/5 text-foreground'
          : 'border-border/70 bg-muted/30 text-foreground'
      }`}
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
        {state.busy && (
          <Spinner
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
        )}
        <span
          className={
            state.status === 'failed'
              ? 'font-medium text-destructive'
              : 'font-medium text-foreground'
          }
        >
          {lifecycleBannerTitle(state, t)}
        </span>
        {state.status === 'recovery_blocked' &&
          (state.kind === 'close' || state.kind === 'delete') && (
            <span className="text-muted-foreground">
              {t('managed.lifecycle.recovery_blocked')}
            </span>
          )}
        {state.action === 'close_archive' &&
          state.kind === 'archive' &&
          ['failed', 'unconfirmed'].includes(state.status) && (
            <span className="text-muted-foreground">
              {t('managed.lifecycle.archiveIncomplete')}
            </span>
          )}
        {state.code && (
          <span className="text-muted-foreground">
            {lifecycleCodeText(state.code, t)}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {state.code === 'turn_active' && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={!interactive}
            onClick={onCancel}
          >
            {t('managed.cancel')}
          </Button>
        )}
        {state.canConfirm &&
          !state.busy &&
          (state.status !== 'failed' ||
            canRetryManagedLifecycleOperation(summary, state)) && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={!interactive}
              onClick={onConfirm}
            >
              {t(
                state.status === 'failed'
                  ? 'managed.lifecycle.retry'
                  : 'managed.lifecycle.confirm',
              )}
            </Button>
          )}
      </div>
    </div>
  );
}
