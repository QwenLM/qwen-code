import { useCallback, useMemo, useState } from 'react';
import type {
  DaemonConnectionState,
  DaemonSessionActions,
} from '../daemon/session/types';
import { useI18n } from '../i18n';
import { getModelDisplayName } from '../utils/modelDisplay';
import { Button } from './ui/button';
import type { SelectionResult } from './use-composer-effort';

export type ModelSelection = NonNullable<
  Parameters<DaemonSessionActions['setModel']>[1]
>;

export function isQueuedModelSwitch(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const meta = (result as { _meta?: unknown })._meta;
  if (!meta || typeof meta !== 'object') return false;
  const boundary = (meta as { modelBoundary?: unknown }).modelBoundary;
  return Boolean(
    boundary &&
      typeof boundary === 'object' &&
      typeof (boundary as { id?: unknown }).id === 'string',
  );
}

export function guardModelItems<T extends { id: string; disabled?: boolean }>(
  items: T[],
  disabled: boolean,
  activeId?: string,
): T[] {
  if (!disabled) return items;
  return items.map((item) =>
    item.disabled || item.id === activeId
      ? item
      : ({ ...item, disabled: true } as T),
  );
}

export interface ModelScopeState {
  busy: boolean;
  pending?: DaemonConnectionState['modelBoundary'];
}

function buildModelScopeProps(
  boundary: DaemonConnectionState['modelBoundary'] | undefined,
  busy: boolean,
  disabled: boolean,
): { modelScope?: ModelScopeState; modelControlsDisabled?: boolean } {
  return {
    modelControlsDisabled: disabled,
    modelScope: {
      busy,
      pending: boundary,
    },
  };
}

function scopeInputs(connection: DaemonConnectionState) {
  const { sessionId, modelBoundary } = connection;
  return {
    sessionId,
    boundary:
      sessionId && modelBoundary?.sessionId === sessionId
        ? modelBoundary
        : undefined,
  };
}

export function modelScopeProps(
  connection: DaemonConnectionState,
  busy: boolean,
  disabled = false,
): { modelScope?: ModelScopeState; modelControlsDisabled?: boolean } {
  const { sessionId, boundary } = scopeInputs(connection);
  if (!sessionId) return {};
  return buildModelScopeProps(boundary, busy, disabled);
}

export function useModelScopeProps(
  connection: DaemonConnectionState,
  busy: boolean,
  disabled = false,
): { modelScope?: ModelScopeState; modelControlsDisabled?: boolean } {
  const { sessionId, boundary } = scopeInputs(connection);
  const hasSession = Boolean(sessionId);
  return useMemo(
    () => (hasSession ? buildModelScopeProps(boundary, busy, disabled) : {}),
    [hasSession, boundary, busy, disabled],
  );
}

export function useModelScope(
  scope: ModelScopeState | undefined,
  onSelect:
    | ((model: string, selection?: ModelSelection) => SelectionResult)
    | undefined,
  items: readonly { id: string; label: string }[],
  disabled: boolean,
) {
  const { t } = useI18n();
  const [cancelling, setCancelling] = useState(false);
  const pending = scope?.pending;
  const pendingModelId = pending?.id ? pending.modelId : undefined;
  const pendingLabel = pendingModelId
    ? (items.find((item) => item.id === pendingModelId)?.label ??
      getModelDisplayName(pendingModelId))
    : undefined;
  const pendingNotice = pendingLabel
    ? t('model.pending', { model: pendingLabel })
    : undefined;
  const selectModel = useCallback(
    (modelId: string): SelectionResult =>
      onSelect ? onSelect(modelId) : false,
    [onSelect],
  );
  const cancelPending = useCallback(
    (modelId: string, id: string) => {
      if (!onSelect) return;
      setCancelling(true);
      void Promise.resolve(onSelect(modelId, { cancelPending: id }))
        .catch(() => {})
        .finally(() => setCancelling(false));
    },
    [onSelect],
  );
  const showScopeControl = Boolean(
    pendingLabel || (scope?.busy && scope.pending),
  );
  return {
    scopeControl: showScopeControl ? (
      <ModelScope
        pending={pending}
        pendingLabel={pendingLabel}
        disabled={disabled || cancelling}
        onCancel={cancelPending}
      />
    ) : undefined,
    scopeBusy: cancelling,
    pendingLabel,
    pendingNotice,
    selectModel,
  };
}

function ModelScope({
  pending,
  pendingLabel,
  disabled,
  onCancel,
}: {
  pending: ModelScopeState['pending'];
  pendingLabel?: string;
  disabled: boolean;
  onCancel: (modelId: string, id: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div
      className="shrink-0 border-b px-3 py-1.5 text-xs"
      data-web-shell-model-scope
    >
      {pending?.id && pending.modelId && pendingLabel ? (
        <div
          role="status"
          className="flex items-center justify-between gap-2"
          data-web-shell-model-pending
        >
          <span
            className="min-w-0 truncate text-muted-foreground"
            title={pending.modelId}
          >
            {t('model.pending', { model: pendingLabel })}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 shrink-0 px-2 text-xs [@media(pointer:coarse)]:min-h-11"
            disabled={disabled}
            onClick={() => onCancel(pending.modelId!, pending.id!)}
          >
            {t('model.cancelPending')}
          </Button>
        </div>
      ) : (
        <div className="text-muted-foreground">{t('model.afterTurn')}</div>
      )}
    </div>
  );
}
