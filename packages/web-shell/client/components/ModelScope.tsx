import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  DaemonConnectionState,
  DaemonSessionActions,
} from '../daemon/session/types';
import { useI18n } from '../i18n';
import { Checkbox } from './ui/checkbox';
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
  defaultScope?: ModelSelection['defaultScope'];
  busy: boolean;
  pending?: DaemonConnectionState['modelBoundary'];
}

function buildModelScopeProps(
  boundary: DaemonConnectionState['modelBoundary'] | undefined,
  scope: unknown,
  busy: boolean,
  disabled: boolean,
): { modelScope?: ModelScopeState; modelControlsDisabled?: boolean } {
  return {
    modelControlsDisabled: disabled,
    modelScope: {
      busy,
      defaultScope:
        boundary && (scope === 'User' || scope === 'Workspace')
          ? scope
          : undefined,
      pending: boundary,
    },
  };
}

function scopeInputs(connection: DaemonConnectionState) {
  const { sessionId, context, modelBoundary } = connection;
  return {
    sessionId,
    scope:
      sessionId && context?.sessionId === sessionId
        ? context.state?._meta?.['modelDefaultScope']
        : undefined,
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
  const { sessionId, scope, boundary } = scopeInputs(connection);
  if (!sessionId) return {};
  return buildModelScopeProps(boundary, scope, busy, disabled);
}

export function useModelScopeProps(
  connection: DaemonConnectionState,
  busy: boolean,
  disabled = false,
): { modelScope?: ModelScopeState; modelControlsDisabled?: boolean } {
  const { sessionId, scope, boundary } = scopeInputs(connection);
  const hasSession = Boolean(sessionId);
  return useMemo(
    () =>
      hasSession ? buildModelScopeProps(boundary, scope, busy, disabled) : {},
    [hasSession, boundary, scope, busy, disabled],
  );
}

export function useModelScope(
  scope: ModelScopeState | undefined,
  owner: object | undefined,
  open: boolean,
  onSelect:
    | ((model: string, selection?: ModelSelection) => SelectionResult)
    | undefined,
  items: readonly { id: string; label: string }[],
  disabled: boolean,
) {
  const [defaultTarget, setDefaultTarget] = useState<string>();
  const targetKey =
    scope?.defaultScope && JSON.stringify([owner, scope.defaultScope]);
  const persist = !!targetKey && targetKey === defaultTarget;
  useEffect(() => {
    setDefaultTarget(undefined);
  }, [open, targetKey]);
  const defaultScope = scope?.defaultScope;
  const selectModel = useCallback(
    (modelId: string): SelectionResult => {
      const result = persist
        ? onSelect?.(modelId, { defaultScope })
        : onSelect?.(modelId);
      setDefaultTarget(undefined);
      return result;
    },
    [defaultScope, onSelect, persist],
  );
  const showScopeControl = Boolean(
    scope && (scope.defaultScope || scope.pending),
  );
  return {
    scopeControl:
      showScopeControl && scope ? (
        <ModelScope
          scope={scope}
          checked={persist}
          onChange={(value) => setDefaultTarget(value ? targetKey : undefined)}
        />
      ) : undefined,
    pendingModel: scope?.pending?.id && (
      <PendingModel
        pending={scope.pending}
        label={items.find((item) => item.id === scope.pending?.modelId)?.label}
        disabled={disabled}
        onSelect={onSelect}
      />
    ),
    selectModel,
  };
}

function ModelScope({
  scope,
  checked,
  onChange,
}: {
  scope: ModelScopeState;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  const { t } = useI18n();
  return (
    <div
      className="shrink-0 border-b px-3 py-1 text-xs"
      data-web-shell-model-scope
    >
      <div className="text-muted-foreground">
        {scope.busy ? t('model.afterTurn') : t('model.thisSession')}
      </div>
      {scope.defaultScope && (
        <label className="flex min-h-11 cursor-pointer items-center gap-2">
          <Checkbox
            checked={checked}
            onCheckedChange={(value) => onChange(value === true)}
          />
          {t('model.alsoDefault', { scope: scope.defaultScope })}
        </label>
      )}
    </div>
  );
}

function PendingModel({
  pending,
  label,
  disabled,
  onSelect,
}: {
  pending: ModelScopeState['pending'];
  label?: string;
  disabled: boolean;
  onSelect?: (id: string, selection: ModelSelection) => void;
}) {
  const { t } = useI18n();
  if (!pending?.id || !pending.modelId) return null;
  const { modelId, id, defaultScope } = pending;
  return (
    <div
      role="status"
      className="flex items-center justify-between gap-2 px-2 text-xs"
      data-web-shell-model-pending
    >
      <span className="min-w-0 truncate" title={modelId}>
        {t('model.pending', { model: label || modelId })}
        {defaultScope && ` · ${defaultScope}`}
      </span>
      <Button
        type="button"
        variant="ghost"
        className="min-h-11"
        disabled={disabled}
        onClick={() => onSelect?.(modelId, { cancelPending: id })}
      >
        {t('common.cancel')}
      </Button>
    </div>
  );
}
