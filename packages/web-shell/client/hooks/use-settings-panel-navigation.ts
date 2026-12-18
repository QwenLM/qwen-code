import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { clearInitialConnectionsSettingsCategory } from '../config/remote-connections';
import type { WebShellSettingsRouteOptions } from '../navigation';
import type { ModelManagementProps } from '../components/messages/ModelManagementSection';
import {
  isItemVisible,
  isSettingVisible,
  type WebShellSettingsOptions,
} from '../settings';
import type { SettingsScope, WebShellRoute } from '../utils/navigationUrl';

export function resolveSettingsCrossLinkGates({
  settingsAvailable,
  managedMode,
  hostFooter,
  settingsPresentation,
}: {
  settingsAvailable: boolean;
  managedMode: boolean;
  hostFooter: false | { items?: readonly string[] } | undefined;
  settingsPresentation: WebShellSettingsOptions | undefined;
}): { canOpenLocalControlSettings: boolean; canOpenDaemonStatus: boolean } {
  const footerAllowed = (item: string) =>
    hostFooter !== false && (hostFooter?.items?.includes(item) ?? true);
  return {
    canOpenLocalControlSettings:
      settingsAvailable &&
      footerAllowed('settings') &&
      isItemVisible('builtin:local-control', settingsPresentation),
    canOpenDaemonStatus: !managedMode && footerAllowed('daemonStatus'),
  };
}

export function reloadModelCatalogs(args: {
  includeSettings: boolean;
  includeSecondary: boolean;
  reloadModelConfigurations: () => Promise<unknown>;
  reloadProviders: () => Promise<unknown>;
  reloadWorkspaceSettings: () => Promise<unknown>;
  reloadSecondaryModelConfigurations: () => Promise<unknown>;
  reloadSecondaryProviders: () => Promise<unknown>;
  reloadSecondarySettings?: () => Promise<unknown>;
  bumpCatalogVersion: () => void;
}) {
  const tasks: Array<Promise<unknown>> = [
    args.reloadModelConfigurations(),
    args.reloadProviders(),
    ...(args.includeSettings ? [args.reloadWorkspaceSettings()] : []),
    ...(args.includeSecondary
      ? [
          args.reloadSecondaryModelConfigurations(),
          args.reloadSecondaryProviders(),
          ...(args.reloadSecondarySettings
            ? [args.reloadSecondarySettings()]
            : []),
        ]
      : []),
  ];
  args.bumpCatalogVersion();
  return Promise.allSettled(
    tasks.map((task) =>
      task.catch((err: unknown) => {
        console.warn('[web-shell] failed to reload model catalogs', err);
      }),
    ),
  );
}

export function buildSettingsModelManagementProps(args: {
  enabled: boolean;
  policy: Pick<ModelManagementProps, 'allowAdd' | 'allowDelete'>;
  providersState: {
    providers: ModelManagementProps['providers'];
    data?: {
      errors?: ModelManagementProps['providerWarnings'];
    };
    loading: boolean;
    error: ModelManagementProps['error'];
    reload?: () => Promise<unknown>;
  };
  modelConfigurations: {
    models: ModelManagementProps['configurations'];
    loading: boolean;
    error: ModelManagementProps['error'];
    reload?: () => Promise<unknown>;
  };
  connection: {
    sessionId?: string;
    currentModel?: string;
  };
  isSecondaryWorkspace?: boolean;
  secondaryWorkspaceCwdRef?: MutableRefObject<string | undefined>;
  sessionWriteBlocked?: boolean;
  t?: (
    key:
      | 'settings.models.switchOtherWorkspace'
      | 'settings.models.switchBlocked'
      | 'settings.models.welcomePreselectHint',
  ) => string;
  catalogVersion?: number;
  bumpCatalogVersion?: () => void;
  onRefreshModels?: ModelManagementProps['onRefreshModels'];
  refreshing?: boolean;
  workspaceSettings?: ModelManagementProps['workspaceSettings'];
  onUpdateConfiguration?: ModelManagementProps['onUpdateConfiguration'];
  onUpdateContextWindow?: ModelManagementProps['onUpdateContextWindow'];
  onTestConnection?: ModelManagementProps['onTestConnection'];
  currentModel?: string;
  busy: boolean;
  onSelectModel: ModelManagementProps['onSelectModel'];
  onDeleteModel: ModelManagementProps['onDeleteModel'];
  allowAddRef: MutableRefObject<{ allowAdd?: boolean }>;
  settingsPresentation: WebShellSettingsOptions | undefined;
  settingsDialogKeyRef: MutableRefObject<string | undefined>;
  setShowAuthDialog: (show: boolean) => void;
}): ModelManagementProps | undefined {
  if (!args.enabled) return undefined;
  const isSecondary = Boolean(args.isSecondaryWorkspace);
  const selectionDisabled = isSecondary || Boolean(args.sessionWriteBlocked);
  const selectionHint = args.t
    ? isSecondary
      ? args.t('settings.models.switchOtherWorkspace')
      : args.sessionWriteBlocked
        ? args.t('settings.models.switchBlocked')
        : !args.connection.sessionId
          ? args.t('settings.models.welcomePreselectHint')
          : undefined
    : undefined;
  const onUpdateContextWindow =
    args.onUpdateContextWindow ??
    (args.onUpdateConfiguration
      ? (key, contextWindowSize) =>
          args.onUpdateConfiguration!(key, { contextWindowSize })
      : undefined);
  const loading =
    args.providersState.loading || args.modelConfigurations.loading;
  const reloadProviders = args.providersState.reload;
  const reloadConfigurations = args.modelConfigurations.reload;
  const onRefreshModels =
    args.onRefreshModels ??
    (reloadProviders || reloadConfigurations
      ? () => {
          const tasks: Array<Promise<unknown>> = [];
          if (reloadProviders) tasks.push(Promise.resolve(reloadProviders()));
          if (reloadConfigurations) {
            tasks.push(Promise.resolve(reloadConfigurations()));
          }
          args.bumpCatalogVersion?.();
          return Promise.allSettled(
            tasks.map((task) =>
              task.catch((err: unknown) => {
                console.warn(
                  '[web-shell] failed to refresh model catalogs',
                  err,
                );
              }),
            ),
          );
        }
      : undefined);
  return {
    ...args.policy,
    providers: args.providersState.providers,
    providerWarnings: args.providersState.data?.errors,
    configurations: args.modelConfigurations.models,
    onUpdateConfiguration: args.onUpdateConfiguration,
    onUpdateContextWindow,
    onTestConnection: args.onTestConnection,
    currentModelId: isSecondary
      ? undefined
      : ((args.connection.sessionId
          ? args.connection.currentModel
          : args.currentModel || args.connection.currentModel) ?? undefined),
    loading,
    error: args.providersState.error ?? args.modelConfigurations.error,
    busy: args.busy,
    selectionDisabled,
    selectionHint,
    catalogVersion: args.catalogVersion,
    onRefreshModels,
    refreshing: args.refreshing ?? loading,
    workspaceSettings: args.workspaceSettings,
    onSelectModel: (modelId) => {
      if (selectionDisabled || args.secondaryWorkspaceCwdRef?.current) return;
      args.onSelectModel(modelId);
    },
    onDeleteModel: args.onDeleteModel,
    onAddModel: () => {
      if (
        !args.allowAddRef.current.allowAdd ||
        !isItemVisible('builtin:model-management', args.settingsPresentation)
      ) {
        return;
      }
      args.settingsDialogKeyRef.current = 'builtin:model-management';
      args.setShowAuthDialog(true);
    },
  };
}

export interface SettingsNavigationSyncController {
  route: WebShellRoute;
  revision: number;
  replaceSettingsParams: (params: WebShellSettingsRouteOptions) => void;
  reconcilePage: (page: undefined) => void;
}

export function reconcileNonUrlPanelNavigation<TPanel>(
  panel: TPanel,
  navigation: Pick<
    SettingsNavigationSyncController,
    'route' | 'revision' | 'reconcilePage'
  >,
  navigationAppliedRevision: number | undefined,
  pendingPanelRef: MutableRefObject<{ panel: TPanel; revision: number } | null>,
): void {
  const leavesPage = navigation.route.page !== 'chat';
  if (leavesPage || navigationAppliedRevision !== navigation.revision) {
    pendingPanelRef.current = {
      panel,
      revision: navigation.revision + (leavesPage ? 1 : 0),
    };
  }
  if (leavesPage) navigation.reconcilePage(undefined);
}

export function dispatchSettingsSubDialog(
  key: string,
  scope: SettingsScope,
  deps: {
    presentation: WebShellSettingsOptions | undefined;
    settingsDialogKeyRef: MutableRefObject<string | undefined>;
    reloadModelConfigurations: () => Promise<unknown>;
    reloadProviders: () => Promise<unknown>;
    setModelSettingScope: (scope: SettingsScope) => void;
    setModelDialogMode: (
      mode: 'advisor' | 'compaction' | 'image' | 'fast' | 'vision',
    ) => void;
    openVoiceModelPicker: (
      scope: SettingsScope,
      source: 'settings',
    ) => Promise<unknown>;
    setShowFallbacksDialog: (show: boolean) => void;
    setModelSettingWorkspaceCwd: (cwd: string | undefined) => void;
    settingsWorkspaceCwd: string | undefined;
  },
): void {
  if (!isSettingVisible(key, deps.presentation)) return;
  deps.settingsDialogKeyRef.current = key;
  // Record the Settings-selected workspace so the picker reads and writes there
  // instead of the session workspace.
  if (key !== 'voiceModel') {
    deps.setModelSettingWorkspaceCwd(deps.settingsWorkspaceCwd);
  }
  if (key === 'advisorModel' || key === 'imageModel') {
    if (key === 'advisorModel') {
      // Advisor is user-only, so it always reads the session catalogs and must
      // refresh them even when a Settings workspace is selected.
      void deps.reloadModelConfigurations();
      void deps.reloadProviders();
    }
    deps.setModelSettingScope(scope);
    deps.setModelDialogMode(key === 'advisorModel' ? 'advisor' : 'image');
  } else if (key === 'fastModel') {
    deps.setModelSettingScope(scope);
    deps.setModelDialogMode('fast');
  } else if (key === 'compactionModel') {
    deps.setModelSettingScope(scope);
    deps.setModelDialogMode('compaction');
  } else if (key === 'visionModel') {
    deps.setModelSettingScope(scope);
    deps.setModelDialogMode('vision');
  } else if (key === 'voiceModel') {
    void deps.openVoiceModelPicker(scope, 'settings');
  } else if (key === 'modelFallbacks') {
    deps.setModelSettingScope(scope);
    deps.setShowFallbacksDialog(true);
  }
}

export function useSettingsPanelNavigation({
  activePanel,
  initialConnectionsSettingsCategory,
  navigation,
  navigationRef,
  openPanel,
  closeMobileDrawer,
  setDaemonStatusTabRequest,
}: {
  activePanel: string | null;
  initialConnectionsSettingsCategory: string | undefined;
  navigation: SettingsNavigationSyncController | undefined;
  navigationRef: MutableRefObject<SettingsNavigationSyncController | undefined>;
  openPanel: (
    panel: 'settings' | 'status',
    options?: WebShellSettingsRouteOptions,
  ) => void;
  closeMobileDrawer: () => void;
  setDaemonStatusTabRequest: Dispatch<
    SetStateAction<{ tab: 'overview' | 'metrics'; key: number }>
  >;
}) {
  const [settingsInitialCategory, setSettingsInitialCategory] = useState<
    string | undefined
  >(
    () =>
      initialConnectionsSettingsCategory ??
      (navigation?.route.page === 'settings'
        ? navigation.route.category
        : undefined),
  );
  const [settingsInitialScope, setSettingsInitialScope] = useState<
    SettingsScope | undefined
  >(() =>
    navigation?.route.page === 'settings' ? navigation.route.scope : undefined,
  );

  useEffect(() => {
    if (initialConnectionsSettingsCategory) {
      clearInitialConnectionsSettingsCategory();
    }
  }, [initialConnectionsSettingsCategory]);

  // Reset only on a real transition away from settings. A mount-time reset
  // would clobber the category that App's route effect just synced: under
  // StrictMode the mount effects replay with the stale `activePanel === null`
  // closure after the sync, and navigationAppliedRef then blocks a re-sync.
  // Carry the last scope only across a direct settings -> status -> settings
  // round trip; leaving to chat or another panel clears it so later visits do
  // not inherit a stale scope from an earlier session in the tab.
  const previousPanelRef = useRef(activePanel);
  const lastSettingsScopeRef = useRef<SettingsScope | undefined>(undefined);
  useEffect(() => {
    if (previousPanelRef.current === 'settings' && activePanel !== 'settings') {
      lastSettingsScopeRef.current =
        activePanel === 'status' ? settingsInitialScope : undefined;
      setSettingsInitialCategory(undefined);
      setSettingsInitialScope(undefined);
    } else if (activePanel !== 'status') {
      lastSettingsScopeRef.current = undefined;
    }
    previousPanelRef.current = activePanel;
  }, [activePanel, settingsInitialScope]);

  const syncFromSettingsRoute = useCallback(
    (route: WebShellRoute, revision: number) => {
      setSettingsInitialCategory(
        route.page === 'settings'
          ? (route.category ??
              (revision === 0 ? initialConnectionsSettingsCategory : undefined))
          : undefined,
      );
      setSettingsInitialScope(
        route.page === 'settings' ? route.scope : undefined,
      );
    },
    [initialConnectionsSettingsCategory],
  );

  const handleSettingsNavigationChange = useCallback(
    (next: WebShellSettingsRouteOptions) => {
      if ('category' in next) setSettingsInitialCategory(next.category);
      if ('scope' in next) setSettingsInitialScope(next.scope);
      navigationRef.current?.replaceSettingsParams(next);
    },
    [navigationRef],
  );

  const handleOpenLocalControlSettings = useCallback(() => {
    // The Daemon Status entrance runs after the settings panel unmounted and the
    // transition reset cleared settingsInitialScope, so fall back to the last
    // scope the user actually had; otherwise the round trip would drop a
    // deliberate User choice back onto the default Workspace tab.
    const scope = settingsInitialScope ?? lastSettingsScopeRef.current;
    setSettingsInitialCategory('Daemon');
    setSettingsInitialScope(scope);
    openPanel('settings', { category: 'Daemon', ...(scope ? { scope } : {}) });
  }, [openPanel, settingsInitialScope]);

  const handleOpenDaemonStatus = useCallback(() => {
    closeMobileDrawer();
    setDaemonStatusTabRequest((prev) => ({
      tab: 'overview',
      key: prev.key + 1,
    }));
    openPanel('status');
  }, [closeMobileDrawer, openPanel, setDaemonStatusTabRequest]);

  return {
    settingsInitialCategory,
    settingsInitialScope,
    syncFromSettingsRoute,
    handleSettingsNavigationChange,
    handleOpenLocalControlSettings,
    handleOpenDaemonStatus,
  };
}
