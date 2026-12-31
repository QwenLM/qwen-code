import type { WebShellModelManagementOptions } from '../../modelManagement';
import {
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  DaemonModelConfiguration,
  DaemonModelConfigurationPatch,
  DaemonModelConfigurationPurpose,
  DaemonModelConfigurationUpdateResult,
  DaemonModelConnectionTestResult,
  DaemonModelPreferenceRow,
  DaemonModelPreferenceScope,
  DaemonSettingDescriptor,
  DaemonStatusCell,
} from '@qwen-code/sdk/daemon';
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  MoreHorizontalIcon,
  RefreshCwIcon,
} from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Badge } from '../ui/badge';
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
import {
  ModelDefaultsDiscardDialog,
  useModelDraftLeaveGuard,
} from './settings/ModelDraftGuard';
import {
  ModelProviderEditDialog,
  type ModelProviderEditDialogEntry,
} from './ModelProviderEditDialog';
import {
  computeModelDeleteImpact,
  type ModelDeleteImpactEntry,
} from './model-delete-impact';
import {
  matchModelManagementFilter,
  matchesModelEntryQuery,
  type ModelManagementSearchMatch,
  type SearchableModelEntry,
} from './settings-search';
import styles from './ModelManagementSection.module.css';

const EMPTY_PREFERENCE_ROWS: DaemonModelPreferenceRow[] = [];
const EMPTY_MODEL_ENTRIES: ModelEntry[] = [];

export interface ModelDeleteTarget {
  key?: string;
  authType: string;
  modelId: string;
  baseUrl?: string;
}

export interface ModelManagementProps extends WebShellModelManagementOptions {
  providers: DaemonWorkspaceProviderStatus[];
  /** Warnings or errors returned by GET /workspace/providers (or qualified sibling). */
  providerWarnings?: readonly DaemonStatusCell[];
  configurations?: DaemonModelConfiguration[];
  onUpdateConfiguration?: (
    key: string,
    patch: DaemonModelConfigurationPatch,
  ) => Promise<DaemonModelConfigurationUpdateResult>;
  onUpdateContextWindow?: (
    key: string,
    size: number | null,
  ) => Promise<DaemonModelConfigurationUpdateResult>;
  onTestConnection?: (key: string) => Promise<DaemonModelConnectionTestResult>;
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
  /** Manually reloads providers, model configurations, and scoped defaults. */
  onRefreshModels?: () => void | Promise<unknown>;
  /** True while a manual or background catalog refresh is in flight. */
  refreshing?: boolean;
  /** Active workspace settings snapshot used to preview delete impacts. */
  workspaceSettings?: readonly DaemonSettingDescriptor[];
  onSelectModel: (modelId: string) => void;
  onDeleteModel: (target: ModelDeleteTarget) => void;
  onAddModel: () => void;
  /** Allow setting the active session model from this list. Defaults to true. */
  allowSelect?: boolean;
  /** Explain that the catalog belongs to another workspace. */
  otherWorkspaceNotice?: boolean;
  /** Do not mark any row as Current (secondary workspace views). */
  suppressCurrent?: boolean;
  /** Per-model defaults, when the workspace can edit them. */
  defaults?: ModelDefaultsState;
  /** Shared defaults controller when a parent manages drafts across views. */
  defaultsController?: ModelDefaults;
  /** Search query supplied by a parent search bar to filter visible rows. */
  externalQuery?: string;
  /** Show only models with saved overrides or unsaved edits in the active scope. */
  modifiedOnly?: boolean;
}

type NonChatModelPurpose = Exclude<DaemonModelConfigurationPurpose, 'chat'>;

const PURPOSE_BADGE_KEYS: Record<NonChatModelPurpose, string> = {
  fast: 'settings.models.badge.fast',
  vision: 'settings.models.badge.vision',
  video: 'auth.purpose.video',
  image: 'settings.models.badge.image',
  voice: 'settings.models.badge.voice',
  realtime: 'settings.models.badge.realtime',
};

const PURPOSE_FULL_LABEL_KEYS: Record<NonChatModelPurpose, string> = {
  fast: 'settings.models.purpose.fast',
  vision: 'settings.models.purpose.vision',
  video: 'auth.purpose.video',
  image: 'auth.purpose.image',
  voice: 'auth.purpose.voice',
  realtime: 'settings.models.purpose.realtime',
};

/** Rows past which the list offers a filter field. */
const FILTER_THRESHOLD = 8;

export interface ModelEntry {
  rowKey: string;
  name: string;
  modelId: string;
  host: string;
  current: boolean;
  contextLimit?: number;
  provider?: DaemonWorkspaceProviderStatus;
  model?: DaemonWorkspaceProviderModel;
  configuration?: DaemonModelConfiguration;
  /** Purpose resolved even for an ambiguous route, where `configuration` is withheld. */
  purposeConfiguration?: DaemonModelConfiguration;
  canSelect: boolean;
  preferences?: DaemonModelPreferenceRow;
}

function rowKeyFor(
  provider: DaemonWorkspaceProviderStatus,
  model: DaemonWorkspaceProviderModel,
): string {
  return `${provider.authType}:${model.modelId}:${model.baseUrl ?? ''}`;
}

function trimEndpointSlash(url: string | undefined): string {
  return (url ?? '').replace(/\/+$/, '');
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
  suppressCurrent = false,
): ModelEntry[] {
  const displayProviders = providers.map((provider) => ({
    ...provider,
    models: [...provider.models],
  }));
  // `ModelRegistry` keeps the FIRST registered config for a duplicated route,
  // so a later entry must not win here — otherwise the purpose shown depends on
  // array order and can disagree with the route actually served.
  const seenConfigurationKeys = new Set<string>();
  const uniqueConfigurations = configurations.filter((config) => {
    if (seenConfigurationKeys.has(config.key)) return false;
    seenConfigurationKeys.add(config.key);
    return true;
  });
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
  const currentRowKey = suppressCurrent
    ? undefined
    : findCurrentRowKey(providers, currentModelId);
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
      // A duplicated route makes the daemon omit `configurationKey`, and can
      // also list the same key twice. The window editor stays withheld in that
      // case, but the purpose must still resolve — otherwise an ambiguous
      // non-chat route silently becomes selectable as the chat model.
      // The row prefers the provider row's registry-effective `purpose`; this
      // fallback only runs when a daemon omits it (or for a synthesized row).
      // Match the route, not the key: two scopes can describe the same route
      // under different keys, and the registry serves the user-scope entry
      // first. Endpoints reach the two sides through different normalizers, so
      // compare them without a trailing slash.
      const purposeMatches = model.configurationKey
        ? uniqueConfigurations.filter(
            (config) => config.key === model.configurationKey,
          )
        : uniqueConfigurations
            .filter(
              (config) =>
                config.authType === provider.authType &&
                config.modelId === model.baseModelId &&
                trimEndpointSlash(config.baseUrl) ===
                  trimEndpointSlash(model.baseUrl),
            )
            .sort(
              (a, b) =>
                (a.scope === 'user' ? 0 : 1) - (b.scope === 'user' ? 0 : 1),
            );
      const purposeCandidates = purposeMatches.slice(0, 1);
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
        purposeConfiguration:
          purposeCandidates.length === 1 ? purposeCandidates[0] : undefined,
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
        current:
          !suppressCurrent && row.isCurrent && currentRowKey === undefined,
        contextLimit: row.contextLimit,
        canSelect: false,
        preferences: row,
      });
    }
  }
  return entries;
}

export function buildModelEntries(
  providers: DaemonWorkspaceProviderStatus[],
  configurations: DaemonModelConfiguration[] = [],
  currentModelId?: string,
  preferences: DaemonModelPreferenceRow[] = [],
  suppressCurrent = false,
): ModelEntry[] {
  return buildEntries(
    providers,
    configurations,
    currentModelId,
    preferences.filter(
      (model) =>
        !isDiscontinuedSettingsModel(model, {
          baseModelId: model.modelId,
          isCurrent: model.isCurrent,
        }),
    ),
    suppressCurrent,
  );
}

export interface WorkspaceModelDefaultsSnapshot {
  workspaceCwd: string;
  storageKey: string;
  state: Omit<ModelDefaultsState, 'scope'>;
}

/**
 * Headless bridge that loads workspace per-model defaults once per daemon and
 * workspace so SettingsMessage can count overrides and preserve unsaved drafts
 * across category switches and search/filter toggles.
 */
export function WorkspaceModelDefaultsBridge({
  workspaceCwd,
  catalogVersion,
  onChange,
}: {
  workspaceCwd: string;
  catalogVersion?: number;
  onChange: (snapshot: WorkspaceModelDefaultsSnapshot | undefined) => void;
}) {
  const { client, baseUrl } = useWorkspace();
  const storageKey = `${baseUrl}:${workspaceCwd}`;
  return (
    <WorkspaceModelDefaultsBridgeInner
      key={storageKey}
      workspaceCwd={workspaceCwd}
      storageKey={storageKey}
      catalogVersion={catalogVersion}
      client={client}
      onChange={onChange}
    />
  );
}

function WorkspaceModelDefaultsBridgeInner({
  workspaceCwd,
  storageKey,
  catalogVersion,
  client,
  onChange,
}: {
  workspaceCwd: string;
  storageKey: string;
  catalogVersion?: number;
  client: ReturnType<typeof useWorkspace>['client'];
  onChange: (snapshot: WorkspaceModelDefaultsSnapshot | undefined) => void;
}) {
  const { data, loading, error, onReload, onSave } = useWorkspaceModelDefaults(
    client,
    workspaceCwd,
    'user',
    catalogVersion,
  );
  useEffect(() => {
    onChange({
      workspaceCwd,
      storageKey,
      state: { data, loading, error, onReload, onSave },
    });
  }, [
    data,
    error,
    loading,
    onChange,
    onReload,
    onSave,
    storageKey,
    workspaceCwd,
  ]);
  useEffect(() => () => onChange(undefined), [onChange]);
  return null;
}

export function useSettingsModelDefaults({
  enabled,
  props,
  workspaceCwd,
  workspaceControl,
  scope,
  isFiltering,
  normalizedQuery,
  modifiedOnly,
  extraDraft,
}: {
  enabled: boolean;
  props: ModelManagementProps | undefined;
  workspaceCwd: string | undefined;
  workspaceControl: ReactNode;
  scope: DaemonModelPreferenceScope;
  isFiltering: boolean;
  normalizedQuery: string;
  modifiedOnly: boolean;
  extraDraft?: {
    dirty: boolean;
    saving?: boolean;
    discard: () => void;
  };
}) {
  const { t } = useI18n();
  const [workspaceDefaults, setWorkspaceDefaults] = useState<
    WorkspaceModelDefaultsSnapshot | undefined
  >();
  const updateWorkspaceDefaults = useCallback(
    (next: WorkspaceModelDefaultsSnapshot | undefined) => {
      setWorkspaceDefaults((prev) => {
        if (prev === next) return prev;
        if (
          prev &&
          next &&
          prev.workspaceCwd === next.workspaceCwd &&
          prev.storageKey === next.storageKey &&
          prev.state.data === next.state.data &&
          prev.state.loading === next.state.loading &&
          prev.state.error === next.state.error &&
          prev.state.onReload === next.state.onReload &&
          prev.state.onSave === next.state.onSave
        ) {
          return prev;
        }
        return next;
      });
    },
    [],
  );
  const canLoadBridge = enabled && Boolean(workspaceCwd) && !props?.defaults;
  const defaultsState = useMemo<ModelDefaultsState | undefined>(() => {
    if (!enabled) return undefined;
    if (props?.defaults) return { ...props.defaults, scope };
    if (workspaceCwd && workspaceDefaults?.workspaceCwd === workspaceCwd) {
      return { ...workspaceDefaults.state, scope };
    }
    return undefined;
  }, [enabled, props?.defaults, scope, workspaceCwd, workspaceDefaults]);

  const entries = useMemo(
    () =>
      enabled && props
        ? buildModelEntries(
            props.providers,
            props.configurations,
            props.currentModelId,
            defaultsState?.data?.models,
          )
        : EMPTY_MODEL_ENTRIES,
    [defaultsState?.data?.models, enabled, props],
  );
  const preferenceRows = useMemo(
    () => entries.flatMap((entry) => entry.preferences ?? []),
    [entries],
  );
  const controller = useModelDefaults(
    defaultsState,
    preferenceRows,
    Boolean(extraDraft?.saving),
  );
  const { discardAll } = controller;
  const activeStorageKey = canLoadBridge
    ? workspaceDefaults?.storageKey
    : undefined;
  const prevStorageKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!canLoadBridge) {
      if (prevStorageKeyRef.current !== undefined) {
        prevStorageKeyRef.current = undefined;
        discardAll();
      }
      return;
    }
    if (!activeStorageKey) return;
    if (
      prevStorageKeyRef.current !== undefined &&
      prevStorageKeyRef.current !== activeStorageKey
    ) {
      discardAll();
    }
    prevStorageKeyRef.current = activeStorageKey;
  }, [activeStorageKey, canLoadBridge, discardAll]);

  const extraDiscard = extraDraft?.discard;
  const extraDirty = Boolean(extraDraft?.dirty);
  const hasDirtyDrafts = controller.totalDirty > 0 || extraDirty;
  const discardAllDrafts = useCallback(() => {
    discardAll();
    if (extraDirty) extraDiscard?.();
  }, [discardAll, extraDiscard, extraDirty]);
  const leaveGuard = useModelDraftLeaveGuard(
    hasDirtyDrafts,
    discardAllDrafts,
    controller.saving || Boolean(extraDraft?.saving),
  );
  const lockedController = useMemo<ModelDefaults>(
    () =>
      leaveGuard.discardDeferred
        ? { ...controller, readOnly: true }
        : controller,
    [controller, leaveGuard.discardDeferred],
  );
  const searchableEntries = useMemo<SearchableModelEntry[]>(
    () =>
      entries.map((entry) => ({
        name: entry.name,
        modelId: entry.modelId,
        host: entry.host,
        preferenceKey: entry.preferences?.key,
      })),
    [entries],
  );
  const filterMatch = useMemo<ModelManagementSearchMatch | null>(
    () =>
      isFiltering && enabled
        ? matchModelManagementFilter({
            entries: searchableEntries,
            normalizedQuery,
            modifiedOnly,
            modifiedPreferenceKeys: controller.modifiedKeys,
            t,
          })
        : null,
    [
      controller.modifiedKeys,
      enabled,
      isFiltering,
      modifiedOnly,
      normalizedQuery,
      searchableEntries,
      t,
    ],
  );

  const overlays = (
    <>
      {canLoadBridge && workspaceCwd && (
        <WorkspaceModelDefaultsBridge
          workspaceCwd={workspaceCwd}
          catalogVersion={props?.catalogVersion}
          onChange={updateWorkspaceDefaults}
        />
      )}
      <ModelDefaultsDiscardDialog
        open={leaveGuard.dialogOpen}
        onCancel={leaveGuard.cancelDiscard}
        onConfirm={leaveGuard.confirmDiscard}
      />
    </>
  );

  const guardedWorkspaceControl = useMemo(
    () =>
      guardWorkspaceControl(
        workspaceControl,
        hasDirtyDrafts,
        leaveGuard.guardNavigation,
      ),
    [hasDirtyDrafts, leaveGuard.guardNavigation, workspaceControl],
  );

  return {
    defaultsState,
    controller: lockedController,
    leaveGuard,
    filterMatch,
    guardedWorkspaceControl,
    overlays,
  };
}

export function guardWorkspaceControl(
  workspaceControl: ReactNode,
  hasDirty: boolean,
  guardNavigation: (action: () => void) => void,
): ReactNode {
  if (
    !hasDirty ||
    !isValidElement<{
      value?: string;
      onValueChange?: (next: string) => void;
    }>(workspaceControl) ||
    typeof workspaceControl.props.onValueChange !== 'function'
  ) {
    return workspaceControl;
  }
  const { value, onValueChange } = workspaceControl.props;
  return cloneElement(workspaceControl, {
    onValueChange: (next: string) => {
      if (next === value) return;
      guardNavigation(() => onValueChange(next));
    },
  });
}

function sameAuthFamily(
  authType: string | undefined,
  target: string | undefined,
): boolean {
  if (authType === target) return true;
  if (!authType || !target) return false;
  const inOpenAiFamily = (value: string) =>
    value === 'openai' || value === 'openai-responses';
  return inOpenAiFamily(authType) && inOpenAiFamily(target);
}

export function ModelManagementSection({
  allowAdd = true,
  allowDelete = true,
  providers,
  providerWarnings,
  configurations = [],
  onUpdateConfiguration,
  onUpdateContextWindow,
  onTestConnection,
  currentModelId,
  loading,
  error,
  busy,
  selectionDisabled = false,
  selectionHint,
  onRefreshModels,
  refreshing = false,
  workspaceSettings,
  onSelectModel,
  onDeleteModel,
  onAddModel,
  allowSelect = true,
  otherWorkspaceNotice = false,
  suppressCurrent = false,
  defaults: defaultsState,
  defaultsController,
  externalQuery,
  modifiedOnly = false,
}: ModelManagementProps) {
  const { t, language } = useI18n();
  const filterId = useId();
  const [filter, setFilter] = useState('');
  const tableRef = useRef<HTMLDivElement>(null);
  const [refreshPending, setRefreshPending] = useState(false);
  const refreshTokenRef = useRef(0);
  const [pendingDelete, setPendingDelete] = useState<{
    label: string;
    target: ModelDeleteTarget;
    impactEntry?: ModelDeleteImpactEntry;
  } | null>(null);
  const [openDialogTarget, setOpenDialogTarget] = useState<{
    rowKey: string;
    configKey?: string;
    baseUrl?: string;
    authType?: string;
    modelId?: string;
    scope?: 'user' | 'workspace';
  } | null>(null);
  const siblingKeysRef = useRef(new Set<string>());
  const dialogTargetResolvedRef = useRef(false);
  const previousDialogConfigKeysRef = useRef(new Set<string>());
  const lastDialogEntryRef = useRef<ModelProviderEditDialogEntry | undefined>(
    undefined,
  );
  const actionsButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const radioName = useId();

  useEffect(() => {
    return () => {
      refreshTokenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!allowDelete) setPendingDelete(null);
  }, [allowDelete]);

  const isRefreshing = Boolean(
    refreshing || refreshPending || defaultsState?.loading,
  );
  const handleRefreshModels = () => {
    if (!onRefreshModels || busy || isRefreshing) return;
    let result: void | Promise<unknown>;
    try {
      result = onRefreshModels();
    } catch {
      return;
    }
    if (
      result !== null &&
      result !== undefined &&
      typeof (result as PromiseLike<unknown>).then === 'function'
    ) {
      const token = ++refreshTokenRef.current;
      setRefreshPending(true);
      Promise.resolve(result)
        .catch(() => {
          /* Loader hooks surface fetch errors in state. */
        })
        .finally(() => {
          if (refreshTokenRef.current === token) setRefreshPending(false);
        });
    }
  };

  const entries = buildModelEntries(
    providers,
    configurations,
    currentModelId,
    defaultsState?.data?.models ?? [],
    suppressCurrent,
  );
  const models = entries.flatMap((entry) => entry.preferences ?? []);
  const localDefaults = useModelDefaults(
    defaultsController ? undefined : defaultsState,
    defaultsController ? EMPTY_PREFERENCE_ROWS : models,
  );
  const defaults = defaultsController ?? localDefaults;
  const showDefaults = models.length > 0;
  const title = t(
    showDefaults ? 'settings.models.defaults' : 'settings.models.title',
  );
  const baseEntries = modifiedOnly
    ? entries.filter(
        (entry) =>
          entry.preferences !== undefined &&
          defaults.modifiedKeys.has(entry.preferences.key),
      )
    : entries;
  const normalizedExternalQuery = externalQuery?.trim().toLowerCase() ?? '';
  const showFilter =
    !normalizedExternalQuery && baseEntries.length > FILTER_THRESHOLD;
  useEffect(() => {
    if (!showFilter) setFilter('');
  }, [showFilter]);

  const current = entries.find((entry) => entry.current);
  const query =
    normalizedExternalQuery || (showFilter ? filter.trim().toLowerCase() : '');
  useEffect(() => {
    if (tableRef.current) tableRef.current.scrollTop = 0;
  }, [query, modifiedOnly]);

  const visible = query
    ? baseEntries.filter((entry) => matchesModelEntryQuery(entry, query))
    : baseEntries;
  const compact = new Intl.NumberFormat(language, { notation: 'compact' });
  const defaultsError = defaultsState?.error;
  const normalizedWarnings = (() => {
    if (!providerWarnings?.length) return [];
    const seen = new Set<string>();
    const items: Array<{ message: string; isError: boolean }> = [];
    for (const cell of providerWarnings) {
      if (cell.status !== 'warning' && cell.status !== 'error') continue;
      const message = cell.error?.trim();
      if (!message || seen.has(message)) continue;
      seen.add(message);
      items.push({ message, isError: cell.status === 'error' });
    }
    return items;
  })();
  const hasProviderError = normalizedWarnings.some((item) => item.isError);

  const activeDialogEntry = (() => {
    if (!openDialogTarget) return undefined;
    if (!openDialogTarget.configKey) {
      return entries.find((entry) => entry.rowKey === openDialogTarget.rowKey);
    }
    const direct = entries.find(
      (entry) => entry.configuration?.key === openDialogTarget.configKey,
    );
    if (direct) return direct;
    // Once the target is lost (deleted or ambiguous), later rows must not be
    // mistaken for its rotated successor, or a draft could land on another row.
    if (!dialogTargetResolvedRef.current) return undefined;
    const currentConfigKeys = new Set(
      entries
        .map((entry) => entry.configuration?.key)
        .filter((key): key is string => key !== undefined),
    );
    // If a known sibling key vanished in this same refresh, an appearing key
    // may be that sibling's rotation rather than the edited row's.
    if (
      [...siblingKeysRef.current].some(
        (key) =>
          previousDialogConfigKeysRef.current.has(key) &&
          !currentConfigKeys.has(key),
      )
    )
      return undefined;

    // Only a newly appearing key can be a rotated version of the edited row.
    // A surviving sibling must never receive its draft after a deletion.
    const candidates = entries.filter(
      ({ configuration }) =>
        configuration &&
        !siblingKeysRef.current.has(configuration.key) &&
        !previousDialogConfigKeysRef.current.has(configuration.key) &&
        sameAuthFamily(configuration.authType, openDialogTarget.authType) &&
        configuration.scope === openDialogTarget.scope &&
        (configuration.modelId === openDialogTarget.modelId ||
          (openDialogTarget.baseUrl &&
            configuration.baseUrl === openDialogTarget.baseUrl)),
    );
    return candidates.length === 1 ? candidates[0] : undefined;
  })();
  useEffect(() => {
    if (!openDialogTarget) {
      siblingKeysRef.current.clear();
      dialogTargetResolvedRef.current = false;
      previousDialogConfigKeysRef.current.clear();
      return;
    }
    const currentConfigKeys = new Set(
      entries
        .map((row) => row.configuration?.key)
        .filter((key): key is string => key !== undefined),
    );
    // An empty catalog is a transient reload/reset snapshot, not proof that
    // the edited row vanished; keep the previous anchor state until rows return.
    if (currentConfigKeys.size === 0) return;
    dialogTargetResolvedRef.current = Boolean(activeDialogEntry);
    previousDialogConfigKeysRef.current = currentConfigKeys;
    if (!activeDialogEntry) return;
    for (const row of entries) {
      if (row !== activeDialogEntry && row.configuration) {
        siblingKeysRef.current.add(row.configuration.key);
      }
    }
    const configuration = activeDialogEntry.configuration;
    if (configuration) {
      setOpenDialogTarget((prev) =>
        prev &&
        (prev.rowKey !== activeDialogEntry.rowKey ||
          prev.configKey !== configuration.key ||
          prev.baseUrl !== configuration.baseUrl ||
          prev.authType !== configuration.authType ||
          prev.modelId !== configuration.modelId ||
          prev.scope !== configuration.scope)
          ? {
              ...prev,
              rowKey: activeDialogEntry.rowKey,
              configKey: configuration.key,
              baseUrl: configuration.baseUrl,
              authType: configuration.authType,
              modelId: configuration.modelId,
              scope: configuration.scope,
            }
          : prev,
      );
    }
  }, [openDialogTarget, activeDialogEntry, entries]);

  const dialogEntryPayload: ModelProviderEditDialogEntry | undefined =
    activeDialogEntry
      ? {
          rowKey: activeDialogEntry.rowKey,
          name: activeDialogEntry.name,
          modelId: activeDialogEntry.modelId,
          description: activeDialogEntry.model?.description ?? undefined,
          baseUrl: activeDialogEntry.model?.baseUrl,
          envKey: activeDialogEntry.model?.envKey,
          details: [
            activeDialogEntry.contextLimit
              ? t('settings.models.contextShort', {
                  tokens: compact.format(activeDialogEntry.contextLimit),
                })
              : undefined,
            ...MODALITIES.filter(
              ([key]) => activeDialogEntry.model?.modalities?.[key],
            ).map(([, label]) => t(label)),
          ].filter((item): item is string => Boolean(item)),
          configuration: activeDialogEntry.configuration,
        }
      : undefined;
  if (dialogEntryPayload) {
    lastDialogEntryRef.current = dialogEntryPayload;
  } else if (openDialogTarget === null) {
    lastDialogEntryRef.current = undefined;
  }
  const resolvedDialogEntry =
    openDialogTarget !== null
      ? (dialogEntryPayload ?? lastDialogEntryRef.current)
      : undefined;

  const toDeleteImpactEntry = (
    entry: ModelEntry,
  ): ModelDeleteImpactEntry | undefined => {
    if (!entry.provider || !entry.model) return undefined;
    return {
      rowKey: entry.rowKey,
      authType: entry.provider.authType,
      modelId: entry.model.baseModelId,
      baseUrl: entry.model.baseUrl ?? entry.configuration?.baseUrl,
      isCurrent: entry.current,
      isRuntime: entry.model.isRuntime,
      configuration: entry.configuration,
    };
  };
  const allImpactEntries = entries
    .map(toDeleteImpactEntry)
    .filter((item): item is ModelDeleteImpactEntry => item !== undefined);
  const activeDeleteImpactEntry = pendingDelete?.impactEntry
    ? (allImpactEntries.find(
        (item) => item.rowKey === pendingDelete.impactEntry?.rowKey,
      ) ?? pendingDelete.impactEntry)
    : undefined;
  const deleteImpact = activeDeleteImpactEntry
    ? computeModelDeleteImpact(
        activeDeleteImpactEntry,
        allImpactEntries,
        workspaceSettings,
      )
    : undefined;
  const hasAffectedReferences = Boolean(
    deleteImpact &&
      (deleteImpact.clearsActiveModel ||
        deleteImpact.affectedReferences.length > 0),
  );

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
        {(onRefreshModels || allowAdd) && (
          <div className={styles.headerActions}>
            {onRefreshModels && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || isRefreshing}
                aria-label={t('settings.models.refreshModels')}
                aria-busy={isRefreshing || undefined}
                title={t('settings.models.refreshModels')}
                onClick={handleRefreshModels}
              >
                <RefreshCwIcon
                  aria-hidden="true"
                  data-icon="inline-start"
                  className={
                    isRefreshing
                      ? 'animate-spin motion-reduce:animate-none'
                      : undefined
                  }
                />
                <span>{t('settings.models.refresh')}</span>
              </Button>
            )}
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
        )}
      </div>

      {otherWorkspaceNotice && (
        <div
          className={styles.hint}
          data-testid="model-management-other-workspace"
        >
          <span role="note">{t('settings.models.otherWorkspaceNotice')}</span>
        </div>
      )}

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
      {normalizedWarnings.length > 0 && (
        <div className={styles.providerWarningsWrap}>
          <Alert
            variant={hasProviderError ? 'destructive' : 'default'}
            data-testid="provider-warnings"
          >
            {hasProviderError ? (
              <AlertCircleIcon aria-hidden="true" />
            ) : (
              <AlertTriangleIcon aria-hidden="true" />
            )}
            <AlertTitle>
              {t('settings.models.providerWarningsTitle')}
            </AlertTitle>
            <AlertDescription>
              {normalizedWarnings.length === 1 ? (
                <span>{normalizedWarnings[0]!.message}</span>
              ) : (
                <ul className={styles.providerWarningsList}>
                  {normalizedWarnings.map((item) => (
                    <li key={item.message}>{item.message}</li>
                  ))}
                </ul>
              )}
            </AlertDescription>
          </Alert>
        </div>
      )}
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
            ref={tableRef}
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
                radioName={radioName}
                defaults={showDefaults ? defaults : undefined}
                busy={busy}
                selectionDisabled={selectionDisabled}
                selectionHint={selectionHint}
                allowDelete={allowDelete}
                allowSelect={allowSelect}
                registerActionsRef={(node) => {
                  if (node) actionsButtonRefs.current.set(entry.rowKey, node);
                  else actionsButtonRefs.current.delete(entry.rowKey);
                }}
                onOpenDetails={() =>
                  setOpenDialogTarget({
                    rowKey: entry.rowKey,
                    configKey: entry.configuration?.key,
                    baseUrl: entry.configuration?.baseUrl,
                    authType: entry.configuration?.authType,
                    modelId: entry.configuration?.modelId,
                    scope: entry.configuration?.scope,
                  })
                }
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
                    impactEntry: toDeleteImpactEntry(entry),
                  });
                }}
              />
            ))}
          </div>
        )}
      </TooltipProvider>
      {showDefaults && defaults.footer}

      <ModelProviderEditDialog
        open={openDialogTarget !== null}
        onOpenChange={(open) => {
          if (!open) setOpenDialogTarget(null);
        }}
        onRestoreFocus={() => {
          const targetRowKey =
            activeDialogEntry?.rowKey ?? openDialogTarget?.rowKey;
          if (targetRowKey) {
            actionsButtonRefs.current.get(targetRowKey)?.focus();
          }
        }}
        onSavedKey={(nextKey, nextModelId) => {
          const previousKey = openDialogTarget?.configKey;
          if (previousKey && nextKey !== previousKey) {
            siblingKeysRef.current.add(previousKey);
          }
          dialogTargetResolvedRef.current = true;
          previousDialogConfigKeysRef.current.clear();
          setOpenDialogTarget((prev) =>
            prev
              ? {
                  ...prev,
                  configKey: nextKey,
                  ...(nextModelId ? { modelId: nextModelId } : {}),
                }
              : prev,
          );
        }}
        entry={resolvedDialogEntry}
        stale={!activeDialogEntry}
        busy={busy}
        onUpdateConfiguration={onUpdateConfiguration}
        onUpdateContextWindow={onUpdateContextWindow}
        onTestConnection={onTestConnection}
      />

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
          {activeDeleteImpactEntry && (
            <div className={styles.note}>
              <span>
                <bdi className={styles.modelId} dir="ltr">
                  {activeDeleteImpactEntry.modelId}
                </bdi>
              </span>
              {activeDeleteImpactEntry.baseUrl && (
                <span>
                  {t('settings.models.endpoint')}{' '}
                  <bdi className={styles.modelBaseUrl} dir="ltr">
                    {activeDeleteImpactEntry.baseUrl.split(/[?#]/)[0]}
                  </bdi>
                </span>
              )}
            </div>
          )}
          {deleteImpact && (deleteImpact.scope || hasAffectedReferences) && (
            <div className={styles.deleteImpact} data-testid="delete-impact">
              {deleteImpact.scope && (
                <div className={styles.deleteImpactScope}>
                  <span className={styles.deleteImpactLabel}>
                    {t('settings.models.deleteScopeFile')}
                  </span>
                  <span>
                    {t(
                      deleteImpact.scope === 'workspace'
                        ? 'settings.modelPreferences.source.workspace'
                        : 'settings.modelPreferences.source.user',
                    )}
                  </span>
                  <code dir="ltr">
                    {deleteImpact.scope === 'workspace'
                      ? '.qwen/settings.json'
                      : '~/.qwen/settings.json'}
                  </code>
                </div>
              )}
              {hasAffectedReferences && (
                <div className={styles.deleteImpactAffected}>
                  <div className={styles.deleteImpactHeading}>
                    {t('settings.models.deleteImpactTitle')}
                  </div>
                  <ul className={styles.deleteImpactList}>
                    {deleteImpact.clearsActiveModel && (
                      <li>{t('settings.models.deleteImpactActiveModel')}</li>
                    )}
                    {deleteImpact.affectedReferences.map((ref) => {
                      const label = t(`settings.label.${ref.kind}`);
                      const text =
                        ref.kind === 'modelFallbacks'
                          ? t('settings.models.deleteImpactFallbacks', {
                              label,
                            })
                          : label;
                      const scopeSummary = ref.scopes
                        .map((s) =>
                          t(
                            s === 'workspace'
                              ? 'settings.modelPreferences.source.workspace'
                              : 'settings.modelPreferences.source.user',
                          ),
                        )
                        .join(', ');
                      return (
                        <li key={ref.kind}>{`${text} · ${scopeSummary}`}</li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          )}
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
  radioName,
  defaults,
  busy,
  selectionDisabled,
  selectionHint,
  allowDelete,
  allowSelect,
  registerActionsRef,
  onOpenDetails,
  onSelect,
  onDelete,
}: {
  entry: ModelEntry;
  radioName: string;
  defaults: ModelDefaults | undefined;
  busy: boolean;
  selectionDisabled: boolean;
  selectionHint: string | undefined;
  allowDelete: boolean;
  allowSelect: boolean;
  registerActionsRef: (node: HTMLButtonElement | null) => void;
  onOpenDetails: () => void;
  onSelect: () => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const { model, configuration } = entry;
  const canDelete = allowDelete && model !== undefined && !model.isRuntime;
  const currentLabel = t('settings.models.current');
  const purposeSource = entry.purposeConfiguration ?? configuration;
  const effectivePurpose = model?.purpose ?? purposeSource?.purpose;
  const nonChatPurpose: NonChatModelPurpose | undefined =
    effectivePurpose && effectivePurpose !== 'chat'
      ? effectivePurpose
      : undefined;
  const purposeBadgeLabel = nonChatPurpose
    ? t(PURPOSE_BADGE_KEYS[nonChatPurpose])
    : undefined;
  const purposeFullLabel = nonChatPurpose
    ? t(PURPOSE_FULL_LABEL_KEYS[nonChatPurpose])
    : undefined;
  const showSavedFallback = Boolean(
    model && !entry.canSelect && !nonChatPurpose,
  );
  const showVisionCapability = Boolean(
    !nonChatPurpose && model?.modalities?.image,
  );
  const scopeLabel = configuration?.scope
    ? t(
        configuration.scope === 'workspace'
          ? 'settings.modelPreferences.source.workspace'
          : 'settings.modelPreferences.source.user',
      )
    : undefined;
  const nonChatDisabledReason =
    nonChatPurpose && purposeBadgeLabel
      ? t('settings.models.purposeNotSelectable', {
          purpose: purposeBadgeLabel,
        })
      : undefined;
  const radioTitle =
    nonChatDisabledReason ?? (selectionDisabled ? selectionHint : undefined);
  const radioAriaLabel = nonChatDisabledReason
    ? `${entry.name} · ${currentLabel} — ${nonChatDisabledReason}`
    : `${entry.name} · ${currentLabel}`;

  return (
    <div role="row" className={styles.row} data-current={entry.current}>
      <div role="rowheader" className={styles.rowMain}>
        <div className={styles.modelName}>
          <span className={styles.nameText}>{entry.name}</span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                ref={registerActionsRef}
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
              <DropdownMenuItem onSelect={onOpenDetails}>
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
        <div className={styles.metaRow}>
          <span className={styles.host}>
            <bdi dir="ltr">{entry.host}</bdi>
          </span>
          {model?.isRuntime && (
            <Badge variant="outline" className={styles.metaBadge}>
              {t('settings.models.runtime')}
            </Badge>
          )}
          {purposeBadgeLabel && (
            <Badge
              variant="secondary"
              className={styles.metaBadge}
              title={purposeFullLabel}
            >
              {purposeBadgeLabel}
            </Badge>
          )}
          {showSavedFallback && (
            <Badge variant="outline" className={styles.metaBadge}>
              {t('settings.models.savedConfiguration')}
            </Badge>
          )}
          {showVisionCapability && (
            <Badge
              variant="outline"
              className={styles.metaBadge}
              title={t('settings.models.visionCapableHint')}
            >
              {t('settings.models.badge.vision')}
            </Badge>
          )}
          {scopeLabel && (
            <Badge variant="outline" className={styles.scopeBadge}>
              {scopeLabel}
            </Badge>
          )}
        </div>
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
            aria-label={radioAriaLabel}
            checked={entry.current}
            disabled={
              busy ||
              selectionDisabled ||
              !entry.canSelect ||
              !allowSelect ||
              Boolean(nonChatPurpose)
            }
            title={radioTitle}
            onChange={onSelect}
          />
        </label>
      </div>
    </div>
  );
}
