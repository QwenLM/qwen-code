import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { runGuardedAction } from '../app-guarded-navigation';
import { clearInitialConnectionsSettingsCategory } from '../config/remote-connections';
import type { WebShellSettingsRouteOptions } from '../navigation';
import {
  isItemVisible,
  isSettingVisible,
  type WebShellSettingsOptions,
} from '../settings';
import type { SettingsScope, WebShellRoute } from '../utils/navigationUrl';
import { hasManagedAppMarker } from '../utils/managed-app-marker';

const runWithoutGuard = (action: () => void) => action();

export function resolveSettingsCrossLinkGates({
  settingsAvailable,
  managedMode,
  managedLocalOpsEnabled = hasManagedAppMarker(),
  hostFooter,
  settingsPresentation,
  allowAddModel = true,
}: {
  settingsAvailable: boolean;
  managedMode: boolean;
  managedLocalOpsEnabled?: boolean;
  hostFooter: false | { items?: readonly string[] } | undefined;
  settingsPresentation: WebShellSettingsOptions | undefined;
  allowAddModel?: boolean;
}): {
  canOpenLocalControlSettings: boolean;
  canOpenDaemonStatus: boolean;
  canAddModelInSettings: boolean;
  canOpenModelManagement: boolean;
} {
  const footerAllowed = (item: string) =>
    hostFooter !== false && (hostFooter?.items?.includes(item) ?? true);
  const canAddModelInSettings =
    allowAddModel &&
    isItemVisible('builtin:model-management', settingsPresentation);
  return {
    canOpenLocalControlSettings:
      settingsAvailable &&
      footerAllowed('settings') &&
      isItemVisible('builtin:local-control', settingsPresentation),
    canOpenDaemonStatus:
      (!managedMode || managedLocalOpsEnabled) && footerAllowed('daemonStatus'),
    canAddModelInSettings,
    canOpenModelManagement:
      settingsAvailable &&
      !managedMode &&
      footerAllowed('settings') &&
      canAddModelInSettings,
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
      mode: 'advisor' | 'compaction' | 'video' | 'image' | 'fast' | 'vision',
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
  if (key === 'advisorModel' || key === 'imageModel' || key === 'videoModel') {
    if (key === 'advisorModel') {
      // Advisor is user-only, so it always reads the session catalogs and must
      // refresh them even when a Settings workspace is selected.
      void deps.reloadModelConfigurations();
      void deps.reloadProviders();
    }
    deps.setModelSettingScope(scope);
    deps.setModelDialogMode(
      key === 'advisorModel'
        ? 'advisor'
        : key === 'videoModel'
          ? 'video'
          : 'image',
    );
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

export interface SettingsFocusTarget {
  category: string;
  targetId: string;
  scope?: SettingsScope;
}

export interface SettingsFocusRequest {
  targetId: string;
  nonce: number;
}

export function useSettingsPanelNavigation({
  activePanel,
  initialConnectionsSettingsCategory,
  navigation,
  navigationRef,
  openPanel,
  closeMobileDrawer,
  guardNavigation,
  setDaemonStatusTabRequest,
}: {
  activePanel: string | null;
  initialConnectionsSettingsCategory: string | undefined;
  navigation: SettingsNavigationSyncController | undefined;
  navigationRef: MutableRefObject<SettingsNavigationSyncController | undefined>;
  openPanel: (
    panel: 'settings' | 'status',
    options?: WebShellSettingsRouteOptions,
  ) => boolean;
  closeMobileDrawer: () => void;
  guardNavigation?: (action: () => void) => void;
  setDaemonStatusTabRequest: Dispatch<
    SetStateAction<{ tab: 'overview' | 'metrics'; key: number }>
  >;
}) {
  const runGuarded = guardNavigation ?? runWithoutGuard;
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
  const [settingsFocusRequest, setSettingsFocusRequest] = useState<
    SettingsFocusRequest | undefined
  >(undefined);
  const lastSettingsRouteRef = useRef<WebShellSettingsRouteOptions | undefined>(
    undefined,
  );
  if (navigation?.route.page === 'settings') {
    lastSettingsRouteRef.current = {
      category: navigation.route.category,
      scope: navigation.route.scope,
    };
  } else if (!lastSettingsRouteRef.current && activePanel === 'settings') {
    lastSettingsRouteRef.current = {
      category: settingsInitialCategory,
      scope: settingsInitialScope,
    };
  }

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
      setSettingsFocusRequest(undefined);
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
      lastSettingsRouteRef.current = {
        category:
          'category' in next
            ? next.category
            : lastSettingsRouteRef.current?.category,
        scope:
          'scope' in next ? next.scope : lastSettingsRouteRef.current?.scope,
      };
      navigationRef.current?.replaceSettingsParams(next);
    },
    [navigationRef],
  );

  const handleOpenLocalControlSettings = useCallback(
    () =>
      runGuardedAction(() => {
        // The Daemon Status entrance runs after the settings panel unmounted and the
        // transition reset cleared settingsInitialScope, so fall back to the last
        // scope the user actually had; otherwise the round trip would drop a
        // deliberate User choice back onto the default Workspace tab.
        const scope = settingsInitialScope ?? lastSettingsScopeRef.current;
        if (
          !openPanel('settings', {
            category: 'Daemon',
            ...(scope ? { scope } : {}),
          })
        )
          return false;
        setSettingsInitialCategory('Daemon');
        setSettingsInitialScope(scope);
        return true;
      }),
    [openPanel, settingsInitialScope],
  );

  const handleOpenSettingTarget = useCallback(
    (target: SettingsFocusTarget) =>
      runGuardedAction(() => {
        const scope =
          target.scope ?? settingsInitialScope ?? lastSettingsScopeRef.current;
        if (
          !openPanel('settings', {
            category: target.category,
            ...(scope ? { scope } : {}),
          })
        )
          return false;
        closeMobileDrawer();
        setSettingsInitialCategory(target.category);
        setSettingsInitialScope(scope);
        setSettingsFocusRequest((prev) => ({
          targetId: target.targetId,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
        return true;
      }),
    [closeMobileDrawer, openPanel, settingsInitialScope],
  );

  const handleOpenModelSettings = useCallback(
    (afterOpen?: () => void) =>
      runGuardedAction(() => {
        if (!openPanel('settings', { category: 'Model' })) return false;
        setSettingsInitialCategory('Model');
        afterOpen?.();
        return true;
      }),
    [openPanel],
  );

  const handleOpenDaemonStatus = useCallback(() => {
    let ran = false;
    let result = true;
    runGuarded(() => {
      ran = true;
      result = runGuardedAction(() => {
        if (!openPanel('status')) return false;
        closeMobileDrawer();
        setDaemonStatusTabRequest((prev) => ({
          tab: 'overview',
          key: prev.key + 1,
        }));
        return true;
      });
    });
    return ran ? result : true;
  }, [closeMobileDrawer, openPanel, runGuarded, setDaemonStatusTabRequest]);

  return {
    settingsInitialCategory,
    settingsInitialScope,
    settingsFocusRequest,
    lastSettingsRouteRef,
    syncFromSettingsRoute,
    handleSettingsNavigationChange,
    handleOpenLocalControlSettings,
    handleOpenModelSettings,
    handleOpenSettingTarget,
    handleOpenDaemonStatus,
  };
}
