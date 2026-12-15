import { useState, useEffect } from 'react';
import type {
  DaemonConnectionState,
  DaemonSessionActions,
} from '../daemon/session/types';
import { useI18n } from '../i18n';
import { Checkbox } from './ui/checkbox';
import { Button } from './ui/button';

export type ModelSelection = NonNullable<
  Parameters<DaemonSessionActions['setModel']>[1]
>;
export interface ModelScopeState {
  defaultScope?: ModelSelection['defaultScope'];
  busy: boolean;
  pending?: DaemonConnectionState['modelBoundary'];
}

export function modelScopeProps(
  connection: DaemonConnectionState,
  busy: boolean,
  disabled = false,
): { modelScope?: ModelScopeState; modelControlsDisabled?: boolean } {
  const { sessionId, context, modelBoundary } = connection;
  if (!sessionId) return {};
  const scope =
    context?.sessionId === sessionId
      ? context.state._meta?.['modelDefaultScope']
      : undefined;
  const boundary =
    modelBoundary?.sessionId === sessionId ? modelBoundary : undefined;
  return {
    modelControlsDisabled: disabled || (busy && !boundary),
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

export function useModelScope(
  scope: ModelScopeState | undefined,
  owner: object | undefined,
  open: boolean,
  onSelect: ((model: string, selection?: ModelSelection) => void) | undefined,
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
  return {
    scopeControl: scope && (
      <ModelScope
        scope={scope}
        checked={persist}
        onChange={(value) => setDefaultTarget(value ? targetKey : undefined)}
      />
    ),
    pendingModel: scope?.pending?.id && (
      <PendingModel
        pending={scope.pending}
        label={items.find((item) => item.id === scope.pending?.modelId)?.label}
        disabled={disabled}
        onSelect={onSelect}
      />
    ),
    selectModel(modelId: string) {
      if (persist) onSelect?.(modelId, { defaultScope: scope?.defaultScope });
      else onSelect?.(modelId);
      setDefaultTarget(undefined);
    },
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
