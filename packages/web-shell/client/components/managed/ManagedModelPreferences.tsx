/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext, useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Card, CardContent } from '../ui/card';
import { SettingSelect } from '../messages/settings/BrowserControls';
import { SettingsRow } from '../messages/settings/SettingsRow';
import { FieldGroup } from '../ui/field';
import { getManagedClientId } from './managed-session-storage';
import { ManagedSettingsDraftContext } from './managed-settings-draft';
import { isUnsupportedModelPreferencesError } from './managed-agent-provider';
import type {
  ManagedAgentProvider,
  ManagedAgentWorkspace,
  ManagedModelDefault,
  ManagedModelPreferencesSnapshot,
} from './managed-agent-provider';

export function matchesManagedDefaults(
  query: string,
  t: ReturnType<typeof useI18n>['t'],
) {
  return [
    t('managed.title'),
    t('settings.models.sessionDefaults'),
    t('settings.label.serve.newSessionModel'),
    t('settings.label.serve.newSessionEffort'),
    t('settings.description.serve.newSessionModel'),
    t('settings.description.serve.newSessionEffort'),
    t('settings.models.scope'),
    t('settings.scope.user'),
    t('settings.scope.workspace'),
    t('settings.action.save'),
    t('settings.modelPreferences.inherit'),
    t('settings.modelPreferences.providerDefault'),
    t('settings.modelPreferences.retry'),
    t('settings.modelPreferences.saveFailed'),
    t('settings.models.saved'),
    t('settings.source.inherited', { scope: t('settings.scope.user') }),
    t('model.none'),
    t('managed.modelDefault'),
    t('managed.model.loading'),
    t('managed.model.reload'),
    t('managed.model.optionsError'),
    t('managed.workspaceLoadFailed'),
    t('settings.option.serve.newSessionModel.unavailable'),
    'serve.newSessionModel',
    'serve.newSessionEffort',
  ].some((label) => label.toLowerCase().includes(query.trim().toLowerCase()));
}

export function ManagedModelPreferences({
  provider,
  query,
  hidden = false,
}: {
  provider: ManagedAgentProvider;
  query: string;
  hidden?: boolean;
}) {
  const { t } = useI18n();
  if (!provider.modelPreferences) return null;
  if (!hidden && !matchesManagedDefaults(query, t)) return null;
  return (
    <div className={hidden ? 'hidden' : undefined}>
      <Preferences
        key={provider.storageKey}
        provider={provider}
        api={provider.modelPreferences}
      />
    </div>
  );
}

function isStaleModelPreferencesError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('status' in error)) return false;
  const { status, code } = error as { status?: unknown; code?: unknown };
  if (status !== 400 && status !== 403 && status !== 404 && status !== 409) {
    return false;
  }
  return (
    code === 'unsupported_model' ||
    code === 'unsupported_reasoning_effort' ||
    code === 'unsupported_feature' ||
    code === 'invalid_reasoning_effort' ||
    code === 'workspace_not_found' ||
    code === 'workspace_forbidden'
  );
}

function sameSelection(
  a: ManagedModelDefault | undefined,
  b: ManagedModelDefault | undefined,
): boolean {
  return (
    a?.modelId === b?.modelId &&
    (a?.reasoningEffort ?? undefined) === (b?.reasoningEffort ?? undefined)
  );
}

function Preferences({
  provider,
  api,
}: {
  provider: ManagedAgentProvider;
  api: NonNullable<ManagedAgentProvider['modelPreferences']>;
}) {
  const { t } = useI18n();
  const [workspaceId, setWorkspaceId] = useState('');
  const [workspaces, setWorkspaces] = useState<ManagedAgentWorkspace[]>([]);
  const [directoryLoaded, setDirectoryLoaded] = useState(false);
  const [directoryFailed, setDirectoryFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [snapshot, setSnapshot] = useState<ManagedModelPreferencesSnapshot>();
  const [status, setStatus] = useState<
    | 'loading'
    | 'failed'
    | 'unsupported'
    | 'ready'
    | 'saving'
    | 'saved'
    | 'error'
  >('loading');
  const [draft, setDraft] = useState<ManagedModelDefault>();
  const supportedRef = useRef(false);
  const draftController = useContext(ManagedSettingsDraftContext);
  const setDraftDirty = draftController?.setDirty;
  const setSavingDraft = draftController?.setSaving;
  const resetToken = draftController?.resetToken;
  const dismissedStaleKeysRef = useRef(new Set<string>());
  const autoDraftStaleKeyRef = useRef<string | undefined>(undefined);
  const snapshotScopeRef = useRef<string | undefined>(undefined);
  const snapshotMatchesScope =
    snapshot !== undefined && snapshotScopeRef.current === workspaceId;
  const snapshotForStale = snapshotMatchesScope ? snapshot : undefined;
  const localForStale = workspaceId
    ? snapshotForStale?.workspace
    : snapshotForStale?.user;
  const staleLocalModel = localForStale?.reasoningEffort
    ? snapshotForStale?.models.find(
        (item) => item.modelId === localForStale.modelId,
      )
    : undefined;
  const staleLocalKey =
    localForStale?.reasoningEffort &&
    staleLocalModel &&
    !staleLocalModel.reasoningEfforts?.includes(localForStale.reasoningEffort)
      ? JSON.stringify([
          workspaceId,
          localForStale.modelId,
          localForStale.reasoningEffort,
        ])
      : undefined;
  useEffect(() => {
    setDraftDirty?.(Boolean(draft) && !autoDraftStaleKeyRef.current);
  }, [draft, setDraftDirty]);
  useEffect(() => {
    if (resetToken === undefined) return;
    if (autoDraftStaleKeyRef.current) {
      dismissedStaleKeysRef.current.add(autoDraftStaleKeyRef.current);
      autoDraftStaleKeyRef.current = undefined;
    }
    setDraft(undefined);
    setStatus((current) => (current === 'error' ? 'ready' : current));
  }, [resetToken]);
  useEffect(
    () => () => {
      setDraftDirty?.(false);
      setSavingDraft?.(false);
    },
    [setDraftDirty, setSavingDraft],
  );
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const binding = provider.workspaceBinding;
    if (!binding) return;
    const clientId = getManagedClientId(provider.storageKey);
    async function load() {
      let cursor: string | undefined;
      const items = new Map<string, ManagedAgentWorkspace>();
      const seen = new Set<string>();
      do {
        if (cursor) {
          if (seen.has(cursor)) throw new Error('Repeated workspace cursor');
          seen.add(cursor);
        }
        const page = await binding!.list({
          clientId,
          cursor,
          limit: 50,
          signal,
        });
        if (signal.aborted || !page.supported) return;
        for (const workspace of page.data)
          if (workspace.canCreateSession)
            items.set(workspace.workspaceId, workspace);
        cursor = page.nextCursor;
      } while (cursor);
      setWorkspaces([...items.values()]);
      setDirectoryLoaded(true);
    }
    setDirectoryFailed(false);
    void load().catch(() => {
      if (!signal.aborted) setDirectoryFailed(true);
    });
    return () => controller.abort();
  }, [provider, retry]);
  useEffect(() => {
    if (!directoryLoaded) return;
    if (
      workspaceId &&
      !workspaces.some((item) => item.workspaceId === workspaceId)
    ) {
      setWorkspaceId('');
    }
  }, [directoryLoaded, workspaceId, workspaces]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setStatus('loading');
    snapshotScopeRef.current = undefined;
    setSnapshot(undefined);
    setDraft(undefined);
    void api.query(workspaceId ? { workspaceId } : {}, { signal }).then(
      (result) => {
        if (signal.aborted) return;
        supportedRef.current = true;
        snapshotScopeRef.current = workspaceId;
        setSnapshot(result);
        setStatus('ready');
      },
      (error: unknown) => {
        if (signal.aborted) return;
        setStatus(
          isUnsupportedModelPreferencesError(error) &&
            !workspaceId &&
            !supportedRef.current
            ? 'unsupported'
            : 'failed',
        );
      },
    );
    return () => controller.abort();
  }, [api, workspaceId, retry]);
  useEffect(() => {
    if (
      !snapshot ||
      snapshotScopeRef.current !== workspaceId ||
      draft !== undefined ||
      !staleLocalKey
    ) {
      return;
    }
    if (dismissedStaleKeysRef.current.has(staleLocalKey)) return;
    const local = workspaceId ? snapshot.workspace : snapshot.user;
    if (!local) return;
    autoDraftStaleKeyRef.current = staleLocalKey;
    setDraft({ modelId: local.modelId });
  }, [draft, snapshot, staleLocalKey, workspaceId]);

  if (status === 'unsupported') {
    return (
      <Card>
        <CardContent className="space-y-1 p-4 text-sm">
          <h3 className="font-medium">
            {t('managed.title')} · {t('settings.models.sessionDefaults')}
          </h3>
          <p className="text-xs text-muted-foreground">{t('model.none')}</p>
        </CardContent>
      </Card>
    );
  }
  const current = snapshotMatchesScope ? snapshot : undefined;
  const activeDraft = snapshotMatchesScope ? draft : undefined;
  const noModels = current?.models.length === 0;
  const local = workspaceId ? current?.workspace : current?.user;
  const effective = local ?? current?.user;
  const selected = activeDraft ?? effective;
  const model = current?.models.find(
    (item) => item.modelId === selected?.modelId,
  );
  const selectedEffort =
    selected?.reasoningEffort &&
    model?.reasoningEfforts?.includes(selected.reasoningEffort)
      ? selected.reasoningEffort
      : undefined;
  let defaultOptionValue = '__server_default__';
  while (current?.models.some((item) => item.modelId === defaultOptionValue)) {
    defaultOptionValue += '_';
  }
  const saving = status === 'saving';
  const locked = saving || Boolean(draftController?.locked);
  async function save(selection?: ManagedModelDefault) {
    setSavingDraft?.(true);
    setStatus('saving');
    try {
      const result = await api.update(
        {
          ...(workspaceId ? { workspaceId } : {}),
          ...(selection ? { selection } : {}),
        },
        {},
      );
      snapshotScopeRef.current = workspaceId;
      setSnapshot(result);
      autoDraftStaleKeyRef.current = undefined;
      setDraft(undefined);
      setStatus('saved');
    } catch (error) {
      if (isStaleModelPreferencesError(error)) {
        snapshotScopeRef.current = undefined;
        setSnapshot(undefined);
        setDraft(undefined);
        setStatus('failed');
      } else {
        setStatus('error');
      }
    } finally {
      setSavingDraft?.(false);
    }
  }
  return (
    <Card>
      <CardContent className="space-y-3 p-4 text-sm">
        <h3 className="font-medium">
          {t('managed.title')} · {t('settings.models.sessionDefaults')}
        </h3>
        {workspaces.length > 0 && (
          <SettingSelect
            ariaLabel={t('settings.models.scope')}
            disabled={locked}
            value={workspaceId ? `workspace:${workspaceId}` : 'user'}
            onChange={(value) => {
              const next =
                value === 'user' ? '' : value.slice('workspace:'.length);
              if (next === workspaceId) return;
              const selectScope = () => {
                snapshotScopeRef.current = undefined;
                setSnapshot(undefined);
                setDraft(undefined);
                setStatus('loading');
                setWorkspaceId(next);
              };
              if (activeDraft && draftController) {
                draftController.guardNavigation(selectScope);
              } else {
                selectScope();
              }
            }}
            options={[
              { value: 'user', label: t('settings.scope.user') },
              ...workspaces.map((item) => ({
                value: `workspace:${item.workspaceId}`,
                label: `${t('settings.scope.workspace')} · ${item.displayName}`,
              })),
            ]}
          />
        )}
        {directoryFailed && (
          <p role="alert">{t('managed.workspaceLoadFailed')}</p>
        )}
        {status === 'loading' && (
          <p role="status">{t('managed.model.loading')}</p>
        )}
        {status === 'failed' && (
          <p role="alert">{t('managed.model.optionsError')}</p>
        )}
        {(status === 'failed' || directoryFailed) && (
          <Button
            type="button"
            disabled={locked}
            variant="outline"
            onClick={() => {
              const reload = () => setRetry(retry + 1);
              if (activeDraft && draftController) {
                draftController.guardNavigation(reload);
              } else {
                reload();
              }
            }}
          >
            {t('settings.modelPreferences.retry')}
          </Button>
        )}
        {current &&
          (noModels ? (
            <p className="text-xs text-muted-foreground">{t('model.none')}</p>
          ) : (
            <FieldGroup className="gap-0 divide-y">
              <SettingsRow
                title={t('settings.label.serve.newSessionModel')}
                description={t('settings.description.serve.newSessionModel')}
                control={
                  <SettingSelect
                    ariaLabel={t('settings.label.serve.newSessionModel')}
                    disabled={locked}
                    value={
                      model?.modelId ?? (effective ? '' : defaultOptionValue)
                    }
                    placeholder={
                      selected
                        ? t('settings.option.serve.newSessionModel.unavailable')
                        : t('managed.modelDefault')
                    }
                    options={[
                      ...(effective
                        ? []
                        : [
                            {
                              value: defaultOptionValue,
                              label: t('managed.modelDefault'),
                            },
                          ]),
                      ...current.models.map(({ modelId, label }) => ({
                        value: modelId,
                        label,
                      })),
                    ]}
                    onChange={(modelId) => {
                      autoDraftStaleKeyRef.current = undefined;
                      if (modelId === defaultOptionValue) {
                        setDraft(undefined);
                        setStatus('ready');
                        return;
                      }
                      const targetModel = current.models.find(
                        (item) => item.modelId === modelId,
                      );
                      const next =
                        effective?.modelId === modelId
                          ? {
                              modelId,
                              ...(effective.reasoningEffort &&
                              targetModel?.reasoningEfforts?.includes(
                                effective.reasoningEffort,
                              )
                                ? {
                                    reasoningEffort: effective.reasoningEffort,
                                  }
                                : {}),
                            }
                          : { modelId };
                      if (modelId === model?.modelId) {
                        if (activeDraft !== undefined) return;
                        if (sameSelection(next, effective)) return;
                      }
                      setDraft(
                        sameSelection(next, effective) ? undefined : next,
                      );
                      setStatus('ready');
                    }}
                  />
                }
              />
              {model && !!model.reasoningEfforts?.length && (
                <SettingsRow
                  title={t('settings.label.serve.newSessionEffort')}
                  control={
                    <SettingSelect
                      ariaLabel={t('settings.label.serve.newSessionEffort')}
                      disabled={locked}
                      value={selectedEffort ?? 'default'}
                      options={[
                        {
                          value: 'default',
                          label: t('settings.modelPreferences.providerDefault'),
                        },
                        ...model.reasoningEfforts.map((value) => ({
                          value,
                          label: t(
                            `settings.option.serve.newSessionEffort.${value}`,
                          ),
                        })),
                      ]}
                      onChange={(value) => {
                        autoDraftStaleKeyRef.current = undefined;
                        const reasoningEffort = model.reasoningEfforts?.find(
                          (item) => item === value,
                        );
                        const next = {
                          modelId: model.modelId,
                          ...(reasoningEffort ? { reasoningEffort } : {}),
                        };
                        setDraft(
                          sameSelection(next, effective) ? undefined : next,
                        );
                        setStatus('ready');
                      }}
                    />
                  }
                />
              )}
            </FieldGroup>
          ))}
        {current &&
          !noModels &&
          workspaceId &&
          !local &&
          !activeDraft &&
          current.user && (
            <p className="text-xs text-muted-foreground">
              {t('settings.source.inherited', {
                scope: t('settings.scope.user'),
              })}
            </p>
          )}
        {current &&
          (!noModels || local || status === 'saved' || status === 'error') && (
            <div className="flex flex-wrap items-center gap-2">
              {!noModels && (
                <Button
                  type="button"
                  size="sm"
                  disabled={!activeDraft || locked}
                  onClick={() => void save(activeDraft)}
                >
                  {t('settings.action.save')}
                </Button>
              )}
              {local && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={locked}
                  onClick={() => {
                    const reset = () => void save();
                    if (activeDraft && draftController) {
                      draftController.guardNavigation(reset);
                    } else {
                      reset();
                    }
                  }}
                >
                  {t('settings.modelPreferences.inherit')}
                </Button>
              )}
              {status === 'saved' && (
                <span role="status">{t('settings.models.saved')}</span>
              )}
              {status === 'error' && (
                <span role="alert">
                  {t('settings.modelPreferences.saveFailed')}
                </span>
              )}
            </div>
          )}
      </CardContent>
    </Card>
  );
}
