import type { WebShellModelManagementOptions } from '../../modelManagement';
import { useEffect, useId, useRef, useState } from 'react';
import type {
  DaemonModelConfiguration,
  DaemonModelConfigurationUpdateResult,
  DaemonModelPreferenceRow,
  DaemonModelPreferenceScope,
} from '@qwen-code/sdk/daemon';
import { MoreHorizontalIcon } from 'lucide-react';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Badge } from '../ui/badge';
import { Field, FieldLabel, FieldDescription } from '../ui/field';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { TooltipProvider } from '../ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../ui/alert-dialog';
import {
  useWorkspace,
  type DaemonWorkspaceProviderModel,
  type DaemonWorkspaceProviderStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { isDiscontinuedSettingsModel } from '../../utils/composerModels';
import {
  ModelDefaultsEditor,
  useModelDefaults,
  useWorkspaceModelDefaults,
  type ModelDefaults,
  type ModelDefaultsState,
} from './ModelPreferencesSection';
import styles from './ModelManagementSection.module.css';

export interface ModelDeleteTarget {
  key?: string;
  authType: string;
  modelId: string;
  baseUrl?: string;
}

export interface ModelManagementProps extends WebShellModelManagementOptions {
  providers: DaemonWorkspaceProviderStatus[];
  configurations?: DaemonModelConfiguration[];
  onUpdateContextWindow?: (
    key: string,
    size: number | null,
  ) => Promise<DaemonModelConfigurationUpdateResult>;
  /** Effective current model id (ACP or base form), for the Current radio. */
  currentModelId: string | undefined;
  loading: boolean;
  error: Error | undefined;
  /** True while a select/delete request is in flight. */
  busy: boolean;
  /** Disables the Current radio (e.g. session write-blocked or viewing another workspace). */
  selectionDisabled?: boolean;
  /** User-visible explanation for disabled switching or welcome pre-selection. */
  selectionHint?: string;
  /** Monotonic counter bumped after mutations so scoped defaults reload. */
  catalogVersion?: number;
  onSelectModel: (modelId: string) => void;
  onDeleteModel: (target: ModelDeleteTarget) => void;
  onAddModel: () => void;
  /** Per-model defaults, when the workspace can edit them. */
  defaults?: ModelDefaultsState;
}

/** Rows past which the list offers a filter field. */
const FILTER_THRESHOLD = 8;

interface ModelEntry {
  rowKey: string;
  name: string;
  modelId: string;
  host: string;
  current: boolean;
  contextLimit?: number;
  provider?: DaemonWorkspaceProviderStatus;
  model?: DaemonWorkspaceProviderModel;
  configuration?: DaemonModelConfiguration;
  canSelect: boolean;
  preferences?: DaemonModelPreferenceRow;
}

function rowKeyFor(
  provider: DaemonWorkspaceProviderStatus,
  model: DaemonWorkspaceProviderModel,
): string {
  return `${provider.authType}:${model.modelId}:${model.baseUrl ?? ''}`;
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

function preferenceHost(row: DaemonModelPreferenceRow | undefined) {
  return row?.provider?.split(' · ', 1)[0];
}

/**
 * Resolves the single row that is "current", returning its row key. Preferring a
 * provider-qualified `modelId` match identifies an endpoint variant precisely.
 * A bare id is used only when it has one possible row; ambiguous ids defer to
 * the server's `isCurrent` flag instead of guessing the first endpoint.
 */
function findCurrentRowKey(
  providers: DaemonWorkspaceProviderStatus[],
  currentModelId: string | undefined,
): string | undefined {
  const all = providers.flatMap((provider) =>
    provider.models.map((model) => ({ provider, model })),
  );
  if (currentModelId) {
    const exact = all.find(({ model }) => model.modelId === currentModelId);
    if (exact) return rowKeyFor(exact.provider, exact.model);
    const byBase = all.filter(
      ({ model }) => model.baseModelId === currentModelId,
    );
    if (byBase.length === 1) {
      return rowKeyFor(byBase[0]!.provider, byBase[0]!.model);
    }
  }
  const flagged = all.find(({ model }) => model.isCurrent);
  return flagged ? rowKeyFor(flagged.provider, flagged.model) : undefined;
}

function buildEntries(
  providers: DaemonWorkspaceProviderStatus[],
  configurations: DaemonModelConfiguration[],
  currentModelId: string | undefined,
  preferences: DaemonModelPreferenceRow[],
): ModelEntry[] {
  const displayProviders = providers.map((provider) => ({
    ...provider,
    models: [...provider.models],
  }));
  const uniqueConfigurations = [
    ...new Map(configurations.map((config) => [config.key, config])).values(),
  ];
  const missing = uniqueConfigurations.filter(
    (config) =>
      !providers.some((provider) =>
        provider.models.some((model) => model.configurationKey === config.key),
      ),
  );
  for (const config of missing) {
    let provider = displayProviders.find(
      (item) => item.authType === config.authType,
    );
    if (!provider) {
      provider = {
        kind: 'model_provider',
        status: 'ok',
        authType: config.authType,
        current: false,
        models: [],
      };
      displayProviders.push(provider);
    }
    provider.models.push({
      configurationKey: config.key,
      modelId: config.key,
      baseModelId: config.modelId,
      name: config.name || config.modelId,
      baseUrl: config.baseUrl,
      envKey: config.envKey,
      contextLimit: config.contextWindowSize,
      isCurrent: false,
      isRuntime: false,
    });
  }
  // Settings is the third surface that has to drop the discontinued built-in
  // OAuth entry, so it asks the shared policy rather than restating it. The
  // filter runs on the merged list, not on `providers`, because the loop above
  // recreates the row from a persisted configuration after the provider input
  // has been read (issue #13965).
  for (const provider of displayProviders) {
    provider.models = provider.models.filter(
      (model) => !isDiscontinuedSettingsModel(provider, model),
    );
  }
  const currentRowKey = findCurrentRowKey(providers, currentModelId);
  const byKey = new Map(preferences.map((row) => [row.key, row]));
  // Daemons that predate `preferenceKey` cannot be joined; leave defaults off
  // rather than list every model twice.
  const joinable = providers.some((provider) =>
    provider.models.some((model) => model.preferenceKey),
  );
  const entries: ModelEntry[] = [];
  for (const provider of displayProviders) {
    for (const model of provider.models) {
      const candidates = configurations.filter(
        (config) => config.key === model.configurationKey,
      );
      const rowKey = rowKeyFor(provider, model);
      const canSelect = providers.some((source) =>
        source.models.includes(model),
      );
      let preferenceRow = model.preferenceKey
        ? byKey.get(model.preferenceKey)
        : undefined;
      if (preferenceRow) {
        // The ACP selector can change when another route for this ID is removed.
        const sameRoute =
          preferenceRow.registryRouteKey && model.registryRouteKey
            ? preferenceRow.registryRouteKey === model.registryRouteKey
            : !preferenceRow.providerModelId ||
              preferenceRow.providerModelId === model.modelId;
        if (!sameRoute) preferenceRow = undefined;
      }
      // Refreshed subscription rows can be matched by their ACP model ID.
      if (
        joinable &&
        canSelect &&
        provider.authType === 'qwen-subscription' &&
        !model.preferenceKey &&
        !model.configurationKey &&
        !model.isRuntime
      ) {
        const matches = preferences.filter(
          (row) =>
            row.authType === provider.authType &&
            (row.providerModelId ?? `${row.modelId}(${row.authType})`) ===
              model.modelId,
        );
        if (matches.length === 1) preferenceRow = byKey.get(matches[0].key);
      }
      if (preferenceRow) byKey.delete(preferenceRow.key);
      const host = model.endpointHost ?? hostOf(model.baseUrl);
      entries.push({
        rowKey,
        name: model.name || model.baseModelId,
        modelId: model.baseModelId,
        host: host ?? provider.authType,
        current: rowKey === currentRowKey,
        contextLimit: model.contextLimit,
        provider,
        model,
        configuration: candidates.length === 1 ? candidates[0] : undefined,
        canSelect,
        preferences: preferenceRow,
      });
    }
  }
  if (joinable) {
    for (const row of byKey.values()) {
      const host = preferenceHost(row);
      entries.push({
        rowKey: `preference:${row.key}`,
        name: row.name,
        modelId: row.modelId,
        host: host ?? row.authType,
        current: row.isCurrent && currentRowKey === undefined,
        contextLimit: row.contextLimit,
        canSelect: false,
        preferences: row,
      });
    }
  }
  return entries;
}

/**
 * Settings → Models with the workspace's per-model defaults attached. Keyed by
 * daemon and workspace so a switch never shows another workspace's drafts.
 */
export function WorkspaceModelSettings({
  workspaceCwd,
  scope,
  ...props
}: ModelManagementProps & {
  workspaceCwd: string;
  scope: DaemonModelPreferenceScope;
}) {
  const { client, baseUrl } = useWorkspace();
  return (
    <ScopedModelSettings
      key={`${baseUrl}:${workspaceCwd}`}
      client={client}
      workspaceCwd={workspaceCwd}
      scope={scope}
      {...props}
    />
  );
}

function ScopedModelSettings({
  client,
  workspaceCwd,
  scope,
  catalogVersion,
  ...props
}: ModelManagementProps & {
  client: ReturnType<typeof useWorkspace>['client'];
  workspaceCwd: string;
  scope: DaemonModelPreferenceScope;
}) {
  const defaults = useWorkspaceModelDefaults(
    client,
    workspaceCwd,
    scope,
    catalogVersion,
  );
  return <ModelManagementSection {...props} defaults={defaults} />;
}

export function ModelManagementSection({
  allowAdd = true,
  allowDelete = true,
  providers,
  configurations = [],
  onUpdateContextWindow,
  currentModelId,
  loading,
  error,
  busy,
  selectionDisabled = false,
  selectionHint,
  onSelectModel,
  onDeleteModel,
  onAddModel,
  defaults: defaultsState,
}: ModelManagementProps) {
  const { t, language } = useI18n();
  const filterId = useId();
  const [filter, setFilter] = useState('');
  const [pendingDelete, setPendingDelete] = useState<{
    label: string;
    target: ModelDeleteTarget;
  } | null>(null);
  const radioName = useId();

  useEffect(() => {
    if (!allowDelete) setPendingDelete(null);
  }, [allowDelete]);

  const entries = buildEntries(
    providers,
    configurations,
    currentModelId,
    (defaultsState?.data?.models ?? []).filter(
      (model) =>
        !isDiscontinuedSettingsModel(model, {
          baseModelId: model.modelId,
          isCurrent: model.isCurrent,
        }),
    ),
  );
  const models = entries.flatMap((entry) => entry.preferences ?? []);
  const defaults = useModelDefaults(defaultsState, models);
  const showDefaults = models.length > 0;
  const title = t(
    showDefaults ? 'settings.models.defaults' : 'settings.models.title',
  );
  const showFilter = entries.length > FILTER_THRESHOLD;
  useEffect(() => {
    if (!showFilter) setFilter('');
  }, [showFilter]);

  const current = entries.find((entry) => entry.current);
  const query = showFilter ? filter.trim().toLowerCase() : '';
  const visible = query
    ? entries.filter((entry) =>
        [entry.name, entry.modelId, entry.host]
          .join('\n')
          .toLowerCase()
          .includes(query),
      )
    : entries;
  const compact = new Intl.NumberFormat(language, { notation: 'compact' });
  const defaultsError = defaultsState?.error;

  return (
    <div className={styles.section} data-testid="model-management">
      <div className={styles.header}>
        <div className={styles.heading}>
          <span className={styles.title}>{title}</span>
          {entries.length > 0 && (
            <span className={styles.subtitle}>
              {[
                t('settings.models.count', { count: entries.length }),
                current
                  ? t('settings.models.currentSummary', { model: current.name })
                  : undefined,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          )}
        </div>
        {allowAdd && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={onAddModel}
          >
            {t('settings.models.add')}
          </Button>
        )}
      </div>

      {showFilter && (
        <div className={styles.filter}>
          <Input
            id={filterId}
            type="search"
            value={filter}
            placeholder={t('settings.models.filter')}
            aria-label={t('settings.models.filter')}
            onChange={(event) => setFilter(event.currentTarget.value)}
          />
        </div>
      )}

      {error && <div className={styles.hint}>{error.message}</div>}
      {(defaultsError || defaults.needsReload) && (
        <div className={styles.notice}>
          <span role="alert">
            {defaultsError?.message ??
              t('settings.modelPreferences.catalogChanged')}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={defaultsState?.onReload}
            disabled={defaultsState?.loading}
          >
            {t(
              defaults.needsReload
                ? 'settings.modelPreferences.reload'
                : 'settings.modelPreferences.retry',
            )}
          </Button>
        </div>
      )}
      {loading && entries.length === 0 && (
        <div className={styles.hint}>{t('settings.models.loading')}</div>
      )}
      {!loading && entries.length === 0 && !error && (
        <div className={styles.hint}>{t('settings.models.empty')}</div>
      )}
      {entries.length > 0 && selectionHint && (
        <div className={styles.hint} role="status">
          {selectionHint}
        </div>
      )}
      {entries.length > 0 && visible.length === 0 && (
        <div className={styles.hint}>{t('settings.models.noMatches')}</div>
      )}

      <TooltipProvider delayDuration={200} disableHoverableContent>
        {visible.length > 0 && (
          <div
            role="table"
            aria-label={title}
            className={styles.table}
            data-defaults={showDefaults}
          >
            <div role="row" className={styles.columns}>
              <span role="columnheader">{t('settings.models.name')}</span>
              {showDefaults && (
                <>
                  <span role="columnheader">
                    {t('settings.models.thinking')}
                  </span>
                  <span role="columnheader">
                    {t('settings.modelPreferences.contextWindow')}
                  </span>
                </>
              )}
              <span role="columnheader" className={styles.defaultCell}>
                {t('settings.models.current')}
              </span>
            </div>
            {visible.map((entry) => (
              <ModelRow
                key={entry.rowKey}
                entry={entry}
                compact={compact}
                radioName={radioName}
                defaults={showDefaults ? defaults : undefined}
                busy={busy}
                selectionDisabled={selectionDisabled}
                selectionHint={selectionHint}
                allowDelete={allowDelete}
                onUpdateContextWindow={onUpdateContextWindow}
                onSelect={() =>
                  !selectionDisabled &&
                  entry.model &&
                  onSelectModel(entry.model.modelId)
                }
                onDelete={() => {
                  const { model, provider } = entry;
                  if (!model || !provider) return;
                  setPendingDelete({
                    label: entry.name,
                    target: {
                      ...(model.configurationKey
                        ? { key: model.configurationKey }
                        : {}),
                      authType: provider.authType,
                      modelId: model.baseModelId,
                      ...(model.baseUrl ? { baseUrl: model.baseUrl } : {}),
                    },
                  });
                }}
              />
            ))}
          </div>
        )}
      </TooltipProvider>
      {showDefaults && defaults.footer}

      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('settings.models.deleteTitle', {
                model: pendingDelete?.label ?? '',
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('settings.models.deleteDescription')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('settings.models.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy}
              onClick={() => {
                if (pendingDelete && allowDelete)
                  onDeleteModel(pendingDelete.target);
                setPendingDelete(null);
              }}
            >
              {t('settings.models.delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

const MODALITIES = [
  ['image', 'auth.advanced.modalityImage'],
  ['video', 'auth.advanced.modalityVideo'],
  ['audio', 'auth.advanced.modalityAudio'],
  ['pdf', 'auth.advanced.modalityPdf'],
] as const;

function ModelRow({
  entry,
  compact,
  radioName,
  defaults,
  busy,
  selectionDisabled,
  selectionHint,
  allowDelete,
  onUpdateContextWindow,
  onSelect,
  onDelete,
}: {
  entry: ModelEntry;
  compact: Intl.NumberFormat;
  radioName: string;
  defaults: ModelDefaults | undefined;
  busy: boolean;
  selectionDisabled: boolean;
  selectionHint: string | undefined;
  allowDelete: boolean;
  onUpdateContextWindow: ModelManagementProps['onUpdateContextWindow'];
  onSelect: () => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [windowDraft, setWindowDraft] = useState<string>();
  const actionsRef = useRef<HTMLButtonElement>(null);
  const { model, configuration } = entry;
  const canDelete = allowDelete && model !== undefined && !model.isRuntime;
  const capabilities = MODALITIES.filter(([key]) => model?.modalities?.[key]);
  const details = [
    entry.contextLimit
      ? t('settings.models.contextShort', {
          tokens: compact.format(entry.contextLimit),
        })
      : undefined,
    ...capabilities.map(([, label]) => t(label)),
  ].filter(Boolean);
  const currentLabel = t('settings.models.current');
  const radioTitle = selectionDisabled ? selectionHint : undefined;

  return (
    <div role="row" className={styles.row} data-current={entry.current}>
      <div role="rowheader" className={styles.rowMain}>
        <div className={styles.modelName}>
          <span className={styles.nameText}>{entry.name}</span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                ref={actionsRef}
                type="button"
                variant="ghost"
                size="icon-sm"
                className={styles.actions}
                disabled={busy}
                aria-label={`${t('settings.models.actions')} · ${entry.name}`}
              >
                <MoreHorizontalIcon aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={() => setDetailsOpen(true)}>
                {t('settings.models.providerConfiguration')}
              </DropdownMenuItem>
              {canDelete && (
                <DropdownMenuItem variant="destructive" onSelect={onDelete}>
                  {t('settings.models.delete')}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <div className={styles.host}>
          <bdi dir="ltr">{entry.host}</bdi>
        </div>
        {model?.isRuntime && (
          <Badge variant="outline">{t('settings.models.runtime')}</Badge>
        )}
        {model && !entry.canSelect && (
          <Badge variant="outline">
            {t('settings.models.savedConfiguration')}
          </Badge>
        )}
      </div>
      {defaults &&
        (entry.preferences ? (
          <ModelDefaultsEditor
            model={entry.preferences}
            label={entry.name}
            defaults={defaults}
          />
        ) : (
          <>
            <span role="cell" className={styles.unavailable}>
              —
            </span>
            <span role="cell" className={styles.unavailable}>
              —
            </span>
          </>
        ))}
      <div role="cell" className={styles.defaultCell}>
        <label title={radioTitle}>
          <span className={styles.mobile}>{currentLabel}</span>
          <input
            type="radio"
            name={radioName}
            aria-label={`${entry.name} · ${currentLabel}`}
            checked={entry.current}
            disabled={busy || selectionDisabled || !entry.canSelect}
            title={radioTitle}
            onChange={onSelect}
          />
        </label>
      </div>
      <Dialog open={detailsOpen} onOpenChange={setDetailsOpen}>
        <DialogContent
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            actionsRef.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {t('settings.models.providerConfiguration')}
            </DialogTitle>
            <DialogDescription>{entry.name}</DialogDescription>
          </DialogHeader>
          <div className={styles.note}>
            <span>
              <bdi className={styles.modelId} dir="ltr">
                {entry.modelId}
              </bdi>
              {details.map((detail) => ` · ${detail}`)}
            </span>
            {model?.description && <span>{model.description}</span>}
            {model?.baseUrl && (
              <span>
                {t('settings.models.endpoint')}{' '}
                <bdi className={styles.modelBaseUrl} dir="ltr">
                  {model.baseUrl.split(/[?#]/)[0]}
                </bdi>
              </span>
            )}
            {model?.envKey && (
              <span>
                {t('settings.models.credentialEnv')} <code>{model.envKey}</code>
              </span>
            )}
            {configuration && configuration.purpose !== 'chat' && (
              <span>{t(`auth.purpose.${configuration.purpose}`)}</span>
            )}
            {configuration?.canEditContextWindow === false && (
              <span>{t('settings.models.ambiguousWindow')}</span>
            )}
          </div>
          {configuration &&
            onUpdateContextWindow &&
            configuration.canEditContextWindow !== false && (
              <ModelWindowEditor
                configuration={configuration}
                busy={busy}
                onSave={onUpdateContextWindow}
                value={windowDraft}
                setValue={setWindowDraft}
              />
            )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ModelWindowEditor({
  configuration,
  busy,
  onSave,
  value,
  setValue,
}: {
  value: string | undefined;
  setValue: (value: string | undefined) => void;
  configuration: DaemonModelConfiguration;
  busy: boolean;
  onSave: NonNullable<ModelManagementProps['onUpdateContextWindow']>;
}) {
  const { t, language } = useI18n();
  const id = useId();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  if (value === undefined)
    return (
      <div className={styles.windowLimit}>
        <span>
          {t('settings.models.editWindow')}{' '}
          {configuration.contextWindowSize?.toLocaleString(language) ??
            t('common.auto')}
        </span>
        <Button
          size="xs"
          variant="ghost"
          disabled={busy}
          aria-label={`${t('settings.models.editWindow')} ${configuration.name || configuration.modelId}`}
          onClick={() => {
            setValue(configuration.contextWindowSize?.toString() ?? '');
            setError('');
            setNotice('');
          }}
        >
          {t('settings.models.edit')}
        </Button>
        {notice && (
          <span role="status" className={styles.windowNotice}>
            {notice}
          </span>
        )}
      </div>
    );
  const valid =
    !value.trim() ||
    (/^\d+$/.test(value.trim()) &&
      Number(value) >= 1 &&
      Number(value) <= 10_000_000);
  return (
    <form
      className="mt-3 flex max-w-md flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!valid || saving || busy) return;
        setSaving(true);
        setError('');
        onSave(configuration.key, value.trim() ? Number(value) : null)
          .then((result) => {
            setValue(undefined);
            setNotice(
              result.runtimeSync?.status === 'failed'
                ? t('settings.models.runtimeSyncFailed')
                : result.requiresRestart
                  ? t('settings.models.windowSaved')
                  : t('settings.models.saved'),
            );
          })
          .catch((err: unknown) =>
            setError(err instanceof Error ? err.message : String(err)),
          )
          .finally(() => setSaving(false));
      }}
    >
      <Field>
        <FieldLabel htmlFor={id}>{t('settings.models.editWindow')}</FieldLabel>
        <Input
          id={id}
          value={value}
          inputMode="numeric"
          placeholder={t('common.auto')}
          disabled={saving || busy}
          aria-invalid={!valid}
          aria-describedby={`${id}-hint`}
          onChange={(event) => setValue(event.target.value)}
        />
        <FieldDescription id={`${id}-hint`}>
          {valid
            ? t('settings.models.windowHint')
            : t('auth.advanced.tokenLimitInvalid', {
                field: t('auth.advanced.contextWindow'),
              })}
        </FieldDescription>
      </Field>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          type="submit"
          size="sm"
          aria-label={`${t('common.save')} ${configuration.name || configuration.modelId}`}
          disabled={!valid || saving || busy}
        >
          {t('common.save')}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={saving || busy}
          aria-label={`${t('settings.models.cancel')} ${configuration.name || configuration.modelId}`}
          onClick={() => setValue(undefined)}
        >
          {t('settings.models.cancel')}
        </Button>
      </div>
    </form>
  );
}
