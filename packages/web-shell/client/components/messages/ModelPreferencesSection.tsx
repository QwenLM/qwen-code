/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useId, useMemo, useState } from 'react';
import {
  DaemonHttpError,
  type DaemonModelPreference,
  type DaemonModelPreferenceEffort,
  type DaemonModelPreferenceField,
  type DaemonModelPreferenceRow,
  type DaemonModelPreferenceScope,
  type DaemonModelPreferences,
  type DaemonModelPreferencesPatch,
  type DaemonClient,
} from '@qwen-code/sdk/daemon';
import { InfoIcon } from 'lucide-react';
import { useDaemonWorkspaceEventSignals } from '../../daemon/session/DaemonSessionProvider';
import { useDaemonResource } from '../../daemon/workspace/hooks/useDaemonResource';
import { useWorkspaceEventReload } from '../../daemon/workspace/hooks/useWorkspaceEventReload';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import styles from './ModelPreferencesSection.module.css';

type DraftRow = {
  contextWindow?: string | null;
  enabled?: boolean | null;
  effort?: DaemonModelPreferenceEffort | null;
};
type Feedback = { error?: string; saved?: boolean };

export interface ModelDefaultsState {
  scope: DaemonModelPreferenceScope;
  data?: DaemonModelPreferences;
  loading?: boolean;
  error?: Error;
  onReload?: () => void;
  onSave: (patch: DaemonModelPreferencesPatch) => Promise<void>;
}

function fieldValue(
  value: DaemonModelPreference,
  field: DaemonModelPreferenceField,
) {
  return field === 'contextWindow'
    ? value.contextWindow
    : value.reasoning?.[field];
}

function isValidContextWindow(value: string, limit: number): boolean {
  const count = Number(value);
  return (
    /^\d+$/u.test(value.trim()) &&
    Number.isSafeInteger(count) &&
    count >= 1 &&
    count <= limit
  );
}

/** Loads and saves the workspace's per-model defaults for `scope`. */
export function useWorkspaceModelDefaults(
  client: DaemonClient,
  workspaceCwd: string,
  scope: DaemonModelPreferenceScope,
  catalogVersion?: number,
): ModelDefaultsState {
  const target = useMemo(
    () => client.workspaceByCwd(workspaceCwd),
    [client, workspaceCwd],
  );
  const load = useCallback(() => target.modelPreferences(), [target]);
  const { data, loading, error, reload, replaceData } = useDaemonResource(
    load,
    { autoLoad: true },
  );
  const signals = useDaemonWorkspaceEventSignals();
  useWorkspaceEventReload(signals?.settingsVersion, reload, true, true);
  useWorkspaceEventReload(catalogVersion, reload, true, true);
  return {
    scope,
    data,
    loading,
    error,
    onReload: reload,
    onSave: async (patch) => {
      replaceData(await target.updateModelPreferences(patch));
    },
  };
}

/** A single patch covers all edited rows, even when the list is filtered. */
export function useModelDefaults(
  state: ModelDefaultsState | undefined,
  models: DaemonModelPreferenceRow[],
) {
  const { t, language } = useI18n();
  const formId = useId();
  const [drafts, setDrafts] = useState<
    Partial<Record<DaemonModelPreferenceScope, Record<string, DraftRow>>>
  >({});
  const [feedback, setFeedback] = useState<
    Partial<Record<DaemonModelPreferenceScope, Feedback>>
  >({});
  const [saving, setSaving] = useState<DaemonModelPreferenceScope>();
  const [staleData, setStaleData] = useState<DaemonModelPreferences>();
  const scope = state?.scope ?? 'user';
  const data = state?.data;
  const needsReload = staleData !== undefined && staleData === data;
  const writable = scope === 'user' || data?.workspaceWritable === true;
  const status = feedback[scope];
  const setStatus = (next?: Feedback) =>
    setFeedback((previous) => ({ ...previous, [scope]: next }));
  const clear = () =>
    setDrafts((previous) => ({ ...previous, [scope]: undefined }));
  const draft = (model: DaemonModelPreferenceRow): DraftRow => {
    const row = { ...drafts[scope]?.[model.key] };
    for (const field of model.locked) delete row[field];
    return row;
  };
  const changes: DaemonModelPreferencesPatch['changes'] = [];
  let invalid: DaemonModelPreferenceRow | undefined;
  for (const model of models) {
    const { key } = model;
    if (!drafts[scope]?.[key]) continue;
    const { contextWindow, enabled, effort } = draft(model);
    const saved = model.values[scope];
    const change: (typeof changes)[number] = { key };
    if (
      contextWindow !== undefined &&
      contextWindow !== (saved.contextWindow?.toString() ?? null)
    ) {
      if (
        contextWindow !== null &&
        !isValidContextWindow(contextWindow, model.contextLimit)
      )
        invalid ??= model;
      change.contextWindow =
        contextWindow === null ? null : Number(contextWindow);
    }
    if (enabled !== undefined && enabled !== (saved.reasoning?.enabled ?? null))
      change.reasoning = { enabled };
    if (effort !== undefined && effort !== (saved.reasoning?.effort ?? null))
      change.reasoning = { ...change.reasoning, effort };
    if (change.contextWindow !== undefined || change.reasoning)
      changes.push(change);
  }
  const canSave =
    changes.length > 0 &&
    writable &&
    !saving &&
    !invalid &&
    !needsReload &&
    !state?.loading;

  async function save() {
    if (!state || !canSave) return;
    setSaving(scope);
    setStatus();
    try {
      await state.onSave({ scope, changes });
      clear();
      setStatus({ saved: true });
    } catch (cause) {
      if (cause instanceof DaemonHttpError && cause.status === 409) {
        setStaleData(data);
      } else {
        setStatus({
          error:
            cause instanceof Error
              ? cause.message
              : t('settings.modelPreferences.saveFailed'),
        });
      }
    } finally {
      setSaving(undefined);
    }
  }

  return {
    formId,
    scope,
    needsReload,
    readOnly: !writable || saving === scope,
    draft,
    edit(key: string, value: DraftRow) {
      setDrafts((previous) => ({
        ...previous,
        [scope]: {
          ...previous[scope],
          [key]: { ...previous[scope]?.[key], ...value },
        },
      }));
      setStatus();
    },
    footer: (
      <form
        id={formId}
        className={styles.footer}
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {status?.error || invalid ? (
          <span role="alert" className={styles.error}>
            {invalid
              ? `${invalid.name} · ${t(
                  'settings.modelPreferences.invalidWindow',
                  {
                    tokens: invalid.contextLimit.toLocaleString(language),
                  },
                )}`
              : status?.error}
          </span>
        ) : (
          <span role="status">
            {status?.saved
              ? t('settings.models.saved')
              : [
                  changes.length &&
                    t('settings.models.modified', { count: changes.length }),
                  t('settings.modelPreferences.appliesNextTurn'),
                ]
                  .filter(Boolean)
                  .join(' · ')}
          </span>
        )}
        <div className="flex gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!changes.length || saving === scope}
            onClick={() => {
              clear();
              setStatus();
            }}
          >
            {t('settings.models.cancel')}
          </Button>
          <Button type="submit" size="sm" disabled={!canSave}>
            {t('settings.models.save')}
          </Button>
        </div>
      </form>
    ),
  };
}

export type ModelDefaults = ReturnType<typeof useModelDefaults>;

export function ModelDefaultsEditor({
  model,
  label,
  defaults,
}: {
  model: DaemonModelPreferenceRow;
  label: string;
  defaults: ModelDefaults;
}) {
  const { t, language } = useI18n();
  const hintId = useId();
  const [showLimit, setShowLimit] = useState(false);
  const { scope, readOnly } = defaults;
  const draft = defaults.draft(model);
  const edit = (value: DraftRow) => defaults.edit(model.key, value);
  const { reasoning, locked, values, contextLimit } = model;
  const scoped = values[scope];
  const inherited = values.inherited[scope];
  const effective = scope === 'user' ? values.userEffective : values.effective;
  const thinking = t('settings.models.thinking');
  const windowLabel = t('settings.modelPreferences.contextWindow');
  const maxTokens = contextLimit.toLocaleString(language);
  const hint = t('settings.modelPreferences.windowHint', { tokens: maxTokens });
  const context = locked.includes('contextWindow')
    ? String(effective.contextWindow ?? contextLimit)
    : draft.contextWindow !== undefined
      ? (draft.contextWindow ?? '')
      : scoped.contextWindow !== undefined
        ? String(Math.min(scoped.contextWindow, contextLimit))
        : '';
  const valid = !context || isValidContextWindow(context, contextLimit);

  function source(title: string, fields: DaemonModelPreferenceField[]) {
    const own = fields.filter(
      (field) =>
        !locked.includes(field) &&
        (draft[field] !== undefined
          ? draft[field] !== null
          : fieldValue(scoped, field) !== undefined),
    );
    const origin = fields.some((field) => locked.includes(field))
      ? 'system'
      : own.length
        ? scope
        : (fields
            .map((field) => model.inheritedSources[scope][field])
            .find((value) => value !== 'model') ?? 'model');
    return (
      <span className={styles.source}>
        {origin === 'model'
          ? t('settings.modelPreferences.providerDefault')
          : t(`settings.modelPreferences.source.${origin}`)}
        {!!own.length && !readOnly && (
          <button
            type="button"
            className={styles.reset}
            aria-label={`${label} · ${title} · ${t('settings.modelPreferences.inherit')}`}
            onClick={() =>
              edit(Object.fromEntries(own.map((field) => [field, null])))
            }
          >
            {t('settings.modelPreferences.inherit')}
          </button>
        )}
      </span>
    );
  }

  function thinkingControl() {
    if (!reasoning) return '—';
    const { canDisable, canEnable, efforts } = reasoning;
    if (!canDisable && !efforts.length)
      return t('settings.modelPreferences.alwaysOn');

    const reset = draft.enabled === null || draft.effort === null;
    const baseline = reset ? inherited.reasoning : effective.reasoning;
    const enabled = !canDisable || (draft.enabled ?? baseline?.enabled);
    const effort = draft.effort ?? baseline?.effort;
    const canToggle = canDisable && !locked.includes('enabled');
    const levels = locked.includes('effort')
      ? efforts.filter((level) => level === effort)
      : efforts;
    const options: string[] = [];
    if (!enabled || canToggle) options.push('none');
    if (enabled || (canToggle && canEnable))
      options.push(...(levels.length ? levels : ['default']));
    const value = !enabled
      ? 'none'
      : levels.length
        ? (effort ?? '')
        : 'default';

    return (
      <Select
        value={options.includes(value) ? value : ''}
        disabled={readOnly || (options.length === 1 && options[0] === value)}
        onValueChange={(selection) => {
          if (selection === 'none') {
            edit({ enabled: false });
          } else {
            edit({
              ...(!enabled ? { enabled: true } : {}),
              ...(selection !== 'default' && !locked.includes('effort')
                ? { effort: selection as DaemonModelPreferenceEffort }
                : {}),
            });
          }
        }}
      >
        <SelectTrigger
          className={styles.thinking}
          aria-label={`${label} · ${thinking}`}
        >
          <SelectValue
            placeholder={t('settings.modelPreferences.providerDefault')}
          />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option} value={option}>
              {t(`reasoning.effort.${option}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  }

  return (
    <>
      <div role="cell" className={styles.field}>
        <span className={styles.mobile}>{thinking}</span>
        {thinkingControl()}
        {reasoning && source(thinking, ['enabled', 'effort'])}
      </div>
      <div role="cell" className={styles.context}>
        <span className={styles.mobile}>{windowLabel}</span>
        <div className={styles.windowControl}>
          <div className={styles.windowField}>
            <Input
              form={defaults.formId}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              aria-label={`${label} · ${windowLabel}`}
              aria-invalid={!valid}
              aria-describedby={valid ? undefined : hintId}
              value={context}
              placeholder={Math.min(
                inherited.contextWindow ?? contextLimit,
                contextLimit,
              ).toLocaleString(language)}
              disabled={readOnly || locked.includes('contextWindow')}
              onChange={(event) => {
                const value = event.currentTarget.value;
                edit({ contextWindow: value.trim() ? value : null });
              }}
            />
            <span className={styles.windowUnit} aria-hidden="true">
              {t('settings.modelPreferences.tokens')}
            </span>
          </div>
          <Tooltip open={showLimit} onOpenChange={setShowLimit}>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className={styles.info}
                aria-label={`${label} · ${windowLabel} · ${hint}`}
                onClick={(event) => {
                  event.preventDefault();
                  setShowLimit(true);
                }}
              >
                <InfoIcon aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent sideOffset={4}>{hint}</TooltipContent>
          </Tooltip>
        </div>
        {!valid && (
          <span id={hintId} className={styles.error}>
            {t('settings.modelPreferences.invalidWindow', {
              tokens: maxTokens,
            })}
          </span>
        )}
        {source(windowLabel, ['contextWindow'])}
      </div>
    </>
  );
}
