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
import { isSettingVisible, type WebShellSettingsOptions } from '../settings';
import type { SettingsScope, WebShellRoute } from '../utils/navigationUrl';

export interface SettingsNavigationSyncController {
  route: WebShellRoute;
  revision: number;
  replaceSettingsParams: (params: WebShellSettingsRouteOptions) => void;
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
    setModelDialogMode: (mode: 'advisor' | 'image' | 'fast' | 'vision') => void;
    openVoiceModelPicker: (
      scope: SettingsScope,
      source: 'settings',
    ) => Promise<unknown>;
    setShowFallbacksDialog: (show: boolean) => void;
  },
): void {
  if (!isSettingVisible(key, deps.presentation)) return;
  deps.settingsDialogKeyRef.current = key;
  if (key === 'advisorModel' || key === 'imageModel') {
    if (key === 'advisorModel') {
      void deps.reloadModelConfigurations();
      void deps.reloadProviders();
    }
    deps.setModelSettingScope(scope);
    deps.setModelDialogMode(key === 'advisorModel' ? 'advisor' : 'image');
  } else if (key === 'fastModel') {
    deps.setModelSettingScope(scope);
    deps.setModelDialogMode('fast');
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
  const previousPanelRef = useRef(activePanel);
  useEffect(() => {
    if (previousPanelRef.current === 'settings' && activePanel !== 'settings') {
      setSettingsInitialCategory(undefined);
      setSettingsInitialScope(undefined);
    }
    previousPanelRef.current = activePanel;
  }, [activePanel]);

  // Survives the transition reset above so a settings → status → settings round
  // trip can restore the scope the user last chose.
  const lastSettingsScopeRef = useRef<SettingsScope | undefined>(undefined);
  useEffect(() => {
    if (settingsInitialScope) {
      lastSettingsScopeRef.current = settingsInitialScope;
    }
  }, [settingsInitialScope]);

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
