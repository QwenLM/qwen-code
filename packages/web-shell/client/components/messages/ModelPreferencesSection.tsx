/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useId, useMemo, useState, type ReactNode } from 'react';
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
import { useDaemonWorkspaceEventSignals } from '../../daemon/session/DaemonSessionProvider';
import { useDaemonResource } from '../../daemon/workspace/hooks/useDaemonResource';
import { useWorkspaceEventReload } from '../../daemon/workspace/hooks/useWorkspaceEventReload';
import { useI18n } from '../../i18n';
import { isDiscontinuedSettingsModel } from '../../utils/composerModels';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Switch } from '../ui/switch';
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

const FIELDS = {
  enabled: 'reasoning.thinking',
  effort: 'reasoning.effort',
  contextWindow: 'settings.modelPreferences.contextWindow',
} as const;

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

/** Per-model drafts for each scope, saved one model at a time. */
export function useModelDefaults(state: ModelDefaultsState | undefined) {
  const { t } = useI18n();
  const [drafts, setDrafts] = useState<
    Partial<Record<DaemonModelPreferenceScope, Record<string, DraftRow>>>
  >({});
  const [feedback, setFeedback] = useState<Record<string, Feedback>>({});
  const [savingId, setSavingId] = useState<string>();
  const [staleData, setStaleData] = useState<DaemonModelPreferences>();
  const scope = state?.scope ?? 'user';
  const data = state?.data;
  const needsReload = staleData !== undefined && staleData === data;
  const writable = scope === 'user' || data?.workspaceWritable === true;
  const rows = (data?.models ?? []).filter(
    (model) =>
      !isDiscontinuedSettingsModel(model, {
        baseModelId: model.modelId,
        isCurrent: model.isCurrent,
      }),
  );
  const id = (key: string) => `${scope}:${key}`;
  const setDraft = (key: string, next: DraftRow | undefined) =>
    setDrafts((previous) => {
      const forScope = { ...previous[scope] };
      if (next && Object.keys(next).length) forScope[key] = next;
      else delete forScope[key];
      return { ...previous, [scope]: forScope };
    });
  const setStatus = (key: string, next: Feedback | undefined) =>
    setFeedback((previous) => {
      const copy = { ...previous };
      if (next) copy[id(key)] = next;
      else delete copy[id(key)];
      return copy;
    });

  const draft = (key: string): DraftRow => drafts[scope]?.[key] ?? {};
  return {
    rows,
    scope,
    writable,
    needsReload,
    saving: savingId !== undefined,
    isSaving: (key: string) => savingId === id(key),
    draft,
    status: (key: string) => feedback[id(key)],
    edit(key: string, value: DraftRow) {
      setDraft(key, { ...draft(key), ...value });
      setStatus(key, undefined);
    },
    cancel(key: string) {
      setDraft(key, undefined);
      setStatus(key, undefined);
    },
    async save(key: string) {
      if (!state) return;
      const { contextWindow, enabled, effort } = draft(key);
      const savedScope = scope;
      setSavingId(id(key));
      setStatus(key, undefined);
      try {
        await state.onSave({
          scope,
          changes: [
            {
              key,
              ...(contextWindow !== undefined
                ? {
                    contextWindow:
                      contextWindow === null ? null : Number(contextWindow),
                  }
                : {}),
              ...(enabled !== undefined || effort !== undefined
                ? {
                    reasoning: {
                      ...(enabled !== undefined ? { enabled } : {}),
                      ...(effort !== undefined ? { effort } : {}),
                    },
                  }
                : {}),
            },
          ],
        });
        setDrafts((previous) => {
          const forScope = { ...previous[savedScope] };
          delete forScope[key];
          return { ...previous, [savedScope]: forScope };
        });
        setFeedback((previous) => ({
          ...previous,
          [`${savedScope}:${key}`]: { saved: true },
        }));
      } catch (cause) {
        if (cause instanceof DaemonHttpError && cause.status === 409) {
          setStaleData(data);
          return;
        }
        setFeedback((previous) => ({
          ...previous,
          [`${savedScope}:${key}`]: {
            error:
              cause instanceof Error
                ? cause.message
                : t('settings.modelPreferences.saveFailed'),
          },
        }));
      } finally {
        setSavingId(undefined);
      }
    },
  };
}

export type ModelDefaults = ReturnType<typeof useModelDefaults>;

/** Effective values for the active scope, as the collapsed row summarizes them. */
export function useDefaultsSummary() {
  const { t, language } = useI18n();
  return (
    model: DaemonModelPreferenceRow,
    scope: DaemonModelPreferenceScope,
  ) => {
    const effective =
      scope === 'user' ? model.values.userEffective : model.values.effective;
    const customized = (field: DaemonModelPreferenceField) =>
      fieldValue(model.values[scope], field) !== undefined ||
      model.inheritedSources[scope][field] !== 'model';
    const parts: string[] = [];
    const enabled = effective.reasoning?.enabled;
    if (
      model.reasoning?.canDisable &&
      customized('enabled') &&
      enabled !== undefined
    )
      parts.push(
        `${t(FIELDS.enabled)} · ${t(enabled ? 'settings.models.on' : 'settings.models.off')}`,
      );
    const effort = effective.reasoning?.effort;
    if (customized('effort') && effort && enabled !== false)
      parts.push(`${t(FIELDS.effort)} · ${t(`reasoning.effort.${effort}`)}`);
    const window = effective.contextWindow;
    if (customized('contextWindow') && window !== undefined)
      parts.push(
        `${t(FIELDS.contextWindow)} · ${window.toLocaleString(language)}`,
      );
    return parts.join(' · ');
  };
}

export function ModelDefaultsEditor({
  model,
  label,
  defaults,
}: {
  model: DaemonModelPreferenceRow;
  /** Model label for accessible field names. */
  label: string;
  defaults: ModelDefaults;
}) {
  const { t, language } = useI18n();
  const hintId = useId();
  const { scope } = defaults;
  const draft = defaults.draft(model.key);
  const status = defaults.status(model.key);
  const readOnly = !defaults.writable || defaults.isSaving(model.key);
  const onEdit = (value: DraftRow) => defaults.edit(model.key, value);
  const scoped = model.values[scope];
  const inherited = model.values.inherited[scope];
  const effective =
    scope === 'user' ? model.values.userEffective : model.values.effective;
  const ownEffort =
    draft.effort === null
      ? undefined
      : (draft.effort ?? scoped.reasoning?.effort);
  const inheritedEnabled =
    scope === 'workspace' ? model.values.user.reasoning?.enabled : undefined;
  const enabled =
    model.reasoning?.canDisable === false ||
    (model.locked.includes('enabled') ||
    (draft.enabled === undefined && draft.effort === undefined)
      ? effective.reasoning?.enabled
      : ((draft.enabled === null
          ? inheritedEnabled
          : (draft.enabled ?? scoped.reasoning?.enabled ?? inheritedEnabled)) ??
        (ownEffort && model.reasoning?.effortEnablesThinking
          ? true
          : inherited.reasoning?.enabled)));
  const effort = model.locked.includes('effort')
    ? effective.reasoning?.effort
    : (ownEffort ?? inherited.reasoning?.effort);
  const inheritedWindow = Math.min(
    inherited.contextWindow ?? model.contextLimit,
    model.contextLimit,
  );
  const context = model.locked.includes('contextWindow')
    ? String(model.values.effective.contextWindow ?? model.contextLimit)
    : draft.contextWindow !== undefined
      ? (draft.contextWindow ?? '')
      : scoped.contextWindow !== undefined
        ? String(Math.min(scoped.contextWindow, model.contextLimit))
        : '';
  const validContext =
    context === '' || isValidContextWindow(context, model.contextLimit);
  const maxTokens = model.contextLimit.toLocaleString(language);
  const fieldLabel = (field: DaemonModelPreferenceField) =>
    `${label} · ${t(FIELDS[field])}`;
  const editable = (field: DaemonModelPreferenceField) =>
    !readOnly && !model.locked.includes(field);
  const dirty = Object.keys(draft).length > 0;
  const canSave =
    dirty &&
    validContext &&
    !readOnly &&
    !defaults.saving &&
    !defaults.needsReload;

  const source = (field: DaemonModelPreferenceField) => {
    const value = draft[field];
    const set =
      value !== undefined
        ? value !== null
        : fieldValue(scoped, field) !== undefined;
    const origin = model.locked.includes(field)
      ? 'system'
      : set
        ? scope
        : model.inheritedSources[scope][field];
    if (origin === 'model') return null;
    return (
      <span className={styles.source}>
        <span>{t(`settings.modelPreferences.source.${origin}`)}</span>
        {set && editable(field) && (
          <button
            type="button"
            className={styles.reset}
            aria-label={`${fieldLabel(field)} · ${t('settings.modelPreferences.inherit')}`}
            onClick={() => onEdit({ [field]: null })}
          >
            {t('settings.modelPreferences.inherit')}
          </button>
        )}
      </span>
    );
  };
  const field = (
    name: DaemonModelPreferenceField,
    control: ReactNode,
    description?: ReactNode,
  ) => (
    <div className={styles.field}>
      <div className={styles.fieldText}>
        <span className={styles.fieldTitle}>{t(FIELDS[name])}</span>
        {(description || source(name)) && (
          <span className={styles.fieldDescription}>
            {description}
            {source(name)}
          </span>
        )}
      </div>
      <div className={styles.fieldControl}>{control}</div>
    </div>
  );

  return (
    <form
      className={styles.editor}
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) void defaults.save(model.key);
      }}
    >
      {model.reasoning &&
        field(
          'enabled',
          model.reasoning.canDisable ? (
            <Switch
              className={styles.thinkingToggle}
              aria-label={fieldLabel('enabled')}
              checked={enabled === true}
              disabled={
                !editable('enabled') ||
                (enabled !== true && !model.reasoning.canEnable)
              }
              onCheckedChange={(value) => onEdit({ enabled: value })}
            />
          ) : (
            <span className={styles.muted}>
              {t('settings.modelPreferences.alwaysOn')}
            </span>
          ),
        )}
      {model.reasoning?.efforts.length
        ? field(
            'effort',
            <Select
              value={effort ?? ''}
              disabled={!editable('effort') || enabled !== true}
              onValueChange={(value) =>
                onEdit({ effort: value as DaemonModelPreferenceEffort })
              }
            >
              <SelectTrigger
                className={styles.effort}
                aria-label={fieldLabel('effort')}
                size="sm"
              >
                <SelectValue
                  placeholder={t('settings.modelPreferences.providerDefault')}
                />
              </SelectTrigger>
              <SelectContent>
                {model.reasoning.efforts.map((value) => (
                  <SelectItem key={value} value={value}>
                    {t(`reasoning.effort.${value}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>,
          )
        : null}
      {field(
        'contextWindow',
        <div className={styles.windowField}>
          <Input
            type="text"
            inputMode="numeric"
            autoComplete="off"
            aria-label={fieldLabel('contextWindow')}
            aria-invalid={!validContext}
            aria-describedby={hintId}
            value={context}
            placeholder={t('settings.modelPreferences.inheritedWindow', {
              tokens: inheritedWindow.toLocaleString(language),
            })}
            disabled={!editable('contextWindow')}
            onChange={(event) => {
              const value = event.currentTarget.value;
              onEdit({ contextWindow: value.trim() === '' ? null : value });
            }}
          />
          <span className={styles.windowUnit} aria-hidden="true">
            {t('settings.modelPreferences.tokens')}
          </span>
        </div>,
        <span
          id={hintId}
          role={validContext ? undefined : 'alert'}
          className={validContext ? undefined : styles.error}
        >
          {validContext
            ? t('settings.modelPreferences.windowHint', { tokens: maxTokens })
            : t('settings.modelPreferences.invalidWindow', {
                tokens: maxTokens,
              })}{' '}
        </span>,
      )}
      {status?.error && (
        <p className={styles.error} role="alert">
          {status.error}
        </p>
      )}
      {(dirty || status?.saved) && (
        <div className={styles.footer}>
          <span className={styles.muted} role="status">
            {status?.saved
              ? t('settings.models.saved')
              : t('settings.modelPreferences.appliesNextTurn')}
          </span>
          {dirty && (
            <>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={`${t('settings.models.cancel')} · ${label}`}
                disabled={defaults.saving}
                onClick={() => defaults.cancel(model.key)}
              >
                {t('settings.models.cancel')}
              </Button>
              <Button
                type="submit"
                size="sm"
                aria-label={`${t('settings.models.save')} · ${label}`}
                disabled={!canSave}
              >
                {t('settings.models.save')}
              </Button>
            </>
          )}
        </div>
      )}
    </form>
  );
}
