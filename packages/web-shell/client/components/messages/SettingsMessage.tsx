import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ArchiveIcon,
  ChevronDownIcon,
  SearchIcon,
  Settings2Icon,
  XIcon,
} from 'lucide-react';
import type {
  DaemonSettingDescriptor,
  DaemonSettingUpdateResult,
  DaemonWorkspaceSettingsStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n, type WebShellLanguage } from '../../i18n';
import type { SettingsLeaveGuard } from '../../hooks/use-settings-leave-guard';
import { ArrowKeyHistoryContext } from '../../WebShellContexts';
import { useBrowserNotificationSettings } from '../../browser-turn-notifications';
import type { UseLiveVoiceSetupResult } from '../../live/useLiveVoiceSetup';
import {
  LANGUAGE_SETTING_KEY,
  useThemePresets,
  type WebShellTheme,
} from '../../themeContext';
import { BrowserAppearanceContext } from '../../themes/useBrowserAppearance';
import { userLevelEffective } from '../../settings-reset-effects';
import {
  ModelManagementSection,
  useSettingsModelDefaults,
  type ModelManagementProps,
} from './ModelManagementSection';
import { AutofixPrSettingsCard } from './AutofixPrSettingsCard';
import type { ManagedAgentProvider } from '../managed/managed-agent-provider';
import {
  ManagedModelPreferences,
  matchesManagedDefaults,
} from '../managed/ManagedModelPreferences';
import { ManagedSettingsDraftContext } from '../managed/managed-settings-draft';
import { hasAutofixPrSettingsDescriptors } from './autofix-pr-settings-model';
import { Alert, AlertAction, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../ui/collapsible';
import {
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '../ui/empty';
import { FieldGroup, FieldSeparator } from '../ui/field';
import { Spinner } from '../ui/spinner';
import { Tabs, TabsContent } from '../ui/tabs';
import {
  DICTATION_SETTINGS,
  isItemVisible,
  type WebShellSettingsOptions,
} from '../../settings';
import {
  collectPendingRestartLabels,
  countFilteredCategoryItems,
  isHttpUnsupportedStatus,
  matchesCodexDiagnosticsQuery,
} from './settings-search';
import { CategoryIcon } from './settings/SettingsRow';
import { SettingsCategoryNav } from './settings/SettingsCategoryNav';
import { SettingsFilterToolbar } from './settings/SettingsFilterToolbar';
import {
  SettingsPageRowItem,
  settingsPageItemKey,
  type SettingsFieldErrors,
} from './settings/SettingsPageRowItem';
import {
  buildSettingsPageCategories,
  countModifiedSettings,
  filterSettingsPageCategories,
  selectSettingsCategoryView,
} from './settings/settings-categories';
import {
  formatSettingLabel,
  resolveSettingsGlobalAlert,
  type ChatWidthMode,
  type Scope,
  type SettingsPageCategory,
  type SettingsPageItem,
} from './settings/settings-formatting';

export { formatSettingLabel };

const MEDIA_MODEL_KEYS = new Set([
  'voiceModel',
  ...DICTATION_SETTINGS,
  'imageModel',
  'videoModel',
]);
const MODEL_FIELDS =
  'gap-0 **:data-[slot=field]:min-h-0 **:data-[slot=field]:gap-3 **:data-[slot=field]:px-4 **:data-[slot=field]:py-3';

interface SettingsMessageProps {
  managedProvider?: ManagedAgentProvider;
  settingsState: SettingsMessageSettingsState;
  presentation?: WebShellSettingsOptions;
  onLanguageChange: (language: WebShellLanguage, scope: Scope) => void;
  /**
   * Applies a model output language through `/language output`. Resolves to
   * whether the value was applied, so a rejected commit can restore the saved
   * value instead of leaving an unsaved draft on screen.
   */
  onOutputLanguageChange: (language: string) => Promise<boolean> | boolean;
  onSubDialog: (settingKey: string, scope: Scope) => void;
  onThemeChange: (theme: WebShellTheme) => void;
  /**
   * Invoked after a reset removes `key` from `scope`, with the post-reset
   * effective value from the reloaded settings. The host applies live side
   * effects (theme, language, slash commands) for the active workspace here.
   */
  onSettingReset?: (
    key: string,
    scope: Scope,
    effective: unknown,
    isSecondaryWorkspace: boolean,
    userEffective?: unknown,
    resetOwner?: { isCurrent: () => boolean },
  ) => void;
  /** Snapshots the active session owner when a reset begins. */
  captureResetOwner?: () => { isCurrent: () => boolean };
  /** True when the panel edits another workspace through the secondary bridge. */
  isSecondaryWorkspace?: boolean;
  chatWidthMode: ChatWidthMode;
  onChatWidthModeChange: (mode: ChatWidthMode) => void;
  /** Model list/add/delete/select, rendered inside the Model category. */
  modelManagementSectionProps?: ModelManagementProps;
  modelPreferencesWorkspaceCwd?: string;
  /** Browser-local remote computer catalog and connection controls. */
  connections?: ReactNode;
  archivedSessions?: ReactNode;
  /**
   * Extra-directory management for the selected workspace. Rendered only on
   * the Workspace scope tab; omitted when the daemon cannot manage them.
   */
  workspaceDirectoriesSection?: ReactNode;
  codexDiagnostics?: ReactNode;
  /**
   * Desktop-shell Conversations root selection (#19428). A shell-level,
   * scope-independent choice; rendered only when the host provides it.
   */
  desktopConversationsSection?: ReactNode;
  /** Optional workspace switcher rendered beside the scope tabs. */
  workspaceControl?: ReactNode;
  embedded?: boolean;
  /** Category to select on open (deep link, e.g. 'Daemon'). */
  initialCategory?: string;
  /** Scope tab to select on open (deep link, e.g. 'user'). */
  initialScope?: Scope;
  /** Deep-link target to scroll into view and focus (e.g. from Cmd+K). */
  focusRequest?: { targetId: string; nonce: number };
  /** Invoked when the user switches category or scope so URL state can sync. */
  onNavigationChange?: (next: { category?: string; scope?: Scope }) => void;
  /** Registers the panel-close guard so App navigation can honor unsaved drafts. */
  registerCloseGuard?: (
    guard:
      | ((
          action: () => void,
          onCancel?: () => void,
          onDispose?: () => void,
        ) => void)
      | null,
  ) => void;
  /** Opens the Daemon Status panel from the Settings -> Daemon view. */
  onOpenDaemonStatus?: () => void;
  /**
   * Whether the active session may write workspace settings. Standalone
   * sessions cannot: their `/language ui --project` is refused, so the UI
   * language row is offered only under the User tab, the one scope it can
   * persist.
   */
  workspaceSettingsWritable?: boolean;
}

export interface SettingsMessageSettingsState {
  status: DaemonWorkspaceSettingsStatus | undefined;
  settings: DaemonSettingDescriptor[];
  loading: boolean;
  error: Error | undefined;
  reload: () => Promise<DaemonWorkspaceSettingsStatus | undefined>;
  setValue: (
    scope: 'workspace' | 'user',
    key: string,
    value: unknown,
  ) => Promise<DaemonSettingUpdateResult>;
  unsetValue?: (
    scope: 'workspace' | 'user',
    key: string,
  ) => Promise<DaemonSettingUpdateResult>;
  liveSetup?: UseLiveVoiceSetupResult;
  workspaceRecapWritable?: boolean;
}

export function SettingsMessage({
  managedProvider,
  settingsState,
  presentation,
  onLanguageChange,
  onOutputLanguageChange,
  onSubDialog,
  onThemeChange,
  onSettingReset,
  captureResetOwner,
  isSecondaryWorkspace = false,
  chatWidthMode,
  onChatWidthModeChange,
  modelManagementSectionProps,
  modelPreferencesWorkspaceCwd,
  connections,
  archivedSessions,
  workspaceDirectoriesSection,
  codexDiagnostics,
  desktopConversationsSection,
  workspaceControl,
  embedded = false,
  initialCategory,
  initialScope,
  focusRequest,
  onNavigationChange,
  registerCloseGuard,
  onOpenDaemonStatus,
  workspaceSettingsWritable = true,
}: SettingsMessageProps) {
  const settingsId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const { language: selectedLanguage, t } = useI18n();
  const localAppearance = useContext(BrowserAppearanceContext) !== null;
  const hasAppearance =
    Boolean(useThemePresets().onThemePresetChange) &&
    isItemVisible('builtin:appearance', presentation);
  const arrowKeyHistory = useContext(ArrowKeyHistoryContext);
  const notifications = useBrowserNotificationSettings();
  const refreshNotificationPermission = notifications?.refreshPermission;
  useEffect(() => {
    refreshNotificationPermission?.();
  }, [refreshNotificationPermission]);
  const {
    status,
    settings,
    loading,
    error,
    reload,
    setValue,
    unsetValue,
    liveSetup,
  } = settingsState;
  // A standalone session has no workspace to write, so opening the panel on
  // the Workspace tab would only offer rows whose session-routed writes are
  // refused (the UI language row). Start on the User tab there instead.
  const defaultScope: Scope = workspaceSettingsWritable ? 'workspace' : 'user';
  // A standalone session cannot write workspace settings, so a deep-linked or
  // bookmarked `scope=workspace` must clamp to User instead of offering rows
  // whose saves the session refuses.
  const resolveScope = useCallback(
    (next?: Scope): Scope =>
      workspaceSettingsWritable ? (next ?? defaultScope) : 'user',
    [workspaceSettingsWritable, defaultScope],
  );
  const [scope, setScope] = useState<Scope>(() => resolveScope(initialScope));
  const appliedInitialScopeRef = useRef<Scope | undefined>(undefined);
  const scopeRef = useRef<Scope>(scope);
  scopeRef.current = scope;
  const scopeBeforeNavigationRef = useRef<Scope | undefined>(undefined);
  const [activeCategory, setActiveCategory] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [modifiedOnly, setModifiedOnly] = useState(false);
  const [unsetUnsupported, setUnsetUnsupported] = useState(false);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const inFlightKeysRef = useRef<Set<string>>(new Set());
  const appliedInitialCategoryRef = useRef<string | undefined>(undefined);
  const promptedInitialCategoryRef = useRef<string | undefined>(undefined);
  const initialCategoryRef = useRef(initialCategory);
  initialCategoryRef.current = initialCategory;
  const pendingCategoryGuardRef = useRef<{
    action: () => void;
    target: string;
    scopeToRestore?: Scope;
  } | null>(null);
  const categoryButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [fieldErrors, setFieldErrors] = useState<SettingsFieldErrors>({});
  const [dismissedAlertKey, setDismissedAlertKey] = useState<string | null>(
    null,
  );
  const hasManualCategorySelectionRef = useRef(false);
  const [restartPendingKeys, setRestartPendingKeys] = useState(
    () => new Set<string>(),
  );
  const restartPending = restartPendingKeys.size > 0;
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const isFiltering = normalizedQuery.length > 0 || modifiedOnly;

  const hasArrowKeyHistory = arrowKeyHistory !== null;
  const hasNotifications = notifications !== undefined;
  const showInitialLoading = loading && !status;
  // These section props are fresh JSX/objects on every App render, so the
  // category shape must depend on their presence only. Depending on the nodes
  // themselves would rebuild the groups on every live-state poll tick while
  // Settings is open, re-running the selection and URL-repair effects below.
  const hasModelManagement = Boolean(
    modelManagementSectionProps || managedProvider?.modelPreferences,
  );
  const hasConnections = Boolean(connections);
  const hasArchivedSessions = Boolean(archivedSessions);
  const hasWorkspaceDirectories = Boolean(workspaceDirectoriesSection);
  const hasDesktopConversations = Boolean(desktopConversationsSection);
  const buildCategories = useCallback(
    (forScope: Scope): SettingsPageCategory[] =>
      buildSettingsPageCategories({
        settings,
        forScope,
        t,
        liveSetup,
        hasArrowKeyHistory,
        hasNotifications,
        hasAppearance,
        hasModelManagement,
        hasConnections,
        hasArchivedSessions,
        hasWorkspaceDirectories,
        hasDesktopConversations,
        presentation,
        showInitialLoading,
        workspaceSettingsWritable,
      }),
    [
      liveSetup,
      settings,
      t,
      hasArrowKeyHistory,
      hasNotifications,
      hasAppearance,
      hasModelManagement,
      hasConnections,
      hasArchivedSessions,
      hasWorkspaceDirectories,
      hasDesktopConversations,
      presentation,
      showInitialLoading,
      workspaceSettingsWritable,
    ],
  );
  const categories = useMemo(
    () => buildCategories(scope),
    [buildCategories, scope],
  );
  const [managedDraftDirty, setManagedDraftDirty] = useState(false);
  const [managedDraftSaving, setManagedDraftSaving] = useState(false);
  const [managedDraftReset, setManagedDraftReset] = useState(0);
  const [managedCardMounted, setManagedCardMounted] = useState(false);
  const discardManagedDraft = useCallback(() => {
    setManagedDraftDirty(false);
    setManagedDraftReset((value) => value + 1);
  }, []);
  const managedExtraDraft = useMemo(
    () => ({
      dirty: managedDraftDirty,
      saving: managedDraftSaving,
      discard: discardManagedDraft,
    }),
    [discardManagedDraft, managedDraftDirty, managedDraftSaving],
  );
  const modelDefaults = useSettingsModelDefaults({
    enabled:
      Boolean(modelManagementSectionProps) &&
      categories.some((category) =>
        category.items.some((item) => item.type === 'model-management'),
      ),
    props: modelManagementSectionProps,
    workspaceCwd: modelPreferencesWorkspaceCwd,
    workspaceControl,
    scope,
    isFiltering,
    normalizedQuery,
    modifiedOnly,
    extraDraft: managedExtraDraft,
  });
  const managedDraftContext = useMemo(
    () => ({
      dirty: managedDraftDirty,
      setDirty: setManagedDraftDirty,
      setSaving: setManagedDraftSaving,
      resetToken: managedDraftReset,
      locked:
        modelDefaults.controller.saving ||
        modelDefaults.leaveGuard.discardDeferred,
      guardNavigation: modelDefaults.leaveGuard.guardNavigation,
    }),
    [
      managedDraftDirty,
      managedDraftReset,
      modelDefaults.controller.saving,
      modelDefaults.leaveGuard.discardDeferred,
      modelDefaults.leaveGuard.guardNavigation,
    ],
  );

  const hasConnectionsCategory = categories.some(
    (category) => category.id === 'Connections',
  );

  const performSelectCategory = useCallback(
    (categoryId: string) => {
      // A manual click consumes any pending initialCategory so async loads
      // cannot snap the selection back to the initial deep link.
      appliedInitialCategoryRef.current = initialCategory;
      scopeBeforeNavigationRef.current = undefined;
      // A manually chosen category survives a scope switch that still offers
      // it, instead of being re-derived and re-emitted to the host.
      hasManualCategorySelectionRef.current = true;
      setActiveCategory(categoryId);
      // A category switch leaves the cross-category filter behind, so the
      // destination shows its own rows rather than an empty filtered view.
      setSearchQuery('');
      setModifiedOnly(false);
      onNavigationChange?.({ category: categoryId });
    },
    [initialCategory, onNavigationChange],
  );

  const { guardNavigation, withdrawNavigation } = modelDefaults.leaveGuard;
  const closeGuard = useMemo(() => {
    const guard: SettingsLeaveGuard = (action, onCancel, onDispose) =>
      guardNavigation(action, onCancel, onDispose);
    guard.withdraw = (action) => withdrawNavigation(action);
    return guard;
  }, [guardNavigation, withdrawNavigation]);
  useEffect(() => {
    if (!registerCloseGuard) return;
    registerCloseGuard(closeGuard);
    return () => registerCloseGuard(null);
  }, [closeGuard, registerCloseGuard]);
  const modelDirtyRef = useRef(false);
  modelDirtyRef.current =
    modelDefaults.controller.totalDirty > 0 || managedDraftDirty;
  const selectCategory = useCallback(
    (categoryId: string) =>
      categoryId === 'Model'
        ? performSelectCategory(categoryId)
        : guardNavigation(() => performSelectCategory(categoryId)),
    [guardNavigation, performSelectCategory],
  );

  useEffect(() => {
    if (initialScope === appliedInitialScopeRef.current) return;
    const nextInitialScope = initialScope;
    appliedInitialScopeRef.current = nextInitialScope;
    if (!nextInitialScope) {
      scopeBeforeNavigationRef.current = undefined;
      return;
    }
    const resolved = resolveScope(nextInitialScope);
    if (resolved !== scopeRef.current) {
      if (!pendingCategoryGuardRef.current) {
        scopeBeforeNavigationRef.current =
          initialCategory &&
          initialCategory !== appliedInitialCategoryRef.current
            ? scopeRef.current
            : undefined;
      }
      setScope(resolved);
    }
    // Repair the URL when the clamp overrides the requested scope so a
    // reload or shared link does not keep claiming the unhonored tab.
    if (resolved !== nextInitialScope) {
      onNavigationChange?.({ scope: resolved });
    }
  }, [initialCategory, initialScope, onNavigationChange, resolveScope]);

  useEffect(() => {
    let carriedScope: Scope | undefined;
    const pendingCategoryGuard = pendingCategoryGuardRef.current;
    if (
      pendingCategoryGuard &&
      pendingCategoryGuard.target !== initialCategory
    ) {
      pendingCategoryGuardRef.current = null;
      withdrawNavigation(pendingCategoryGuard.action);
      if (promptedInitialCategoryRef.current === pendingCategoryGuard.target) {
        promptedInitialCategoryRef.current = undefined;
      }
      carriedScope = pendingCategoryGuard.scopeToRestore;
    }
    if (!initialCategory) {
      appliedInitialCategoryRef.current = undefined;
      promptedInitialCategoryRef.current = undefined;
      scopeBeforeNavigationRef.current = undefined;
    }
    if (categories.length === 0) return;
    if (showInitialLoading && activeCategory) return;
    if (
      initialCategory &&
      initialCategory !== appliedInitialCategoryRef.current &&
      categories.some((category) => category.id === initialCategory)
    ) {
      if (initialCategory === activeCategory) {
        // Echo of a manual category click (already applied locally) or a deep
        // link to the current category: there is nothing to switch or discard.
        appliedInitialCategoryRef.current = initialCategory;
        promptedInitialCategoryRef.current = undefined;
        scopeBeforeNavigationRef.current = undefined;
        return;
      }
      if (promptedInitialCategoryRef.current === initialCategory) return;
      const apply = () => {
        if (pendingCategoryGuardRef.current?.action === apply) {
          pendingCategoryGuardRef.current = null;
        }
        if (initialCategoryRef.current !== initialCategory) return;
        promptedInitialCategoryRef.current = undefined;
        scopeBeforeNavigationRef.current = undefined;
        appliedInitialCategoryRef.current = initialCategory;
        setActiveCategory(initialCategory);
      };
      const cancelPrompt = () => {
        const guard = pendingCategoryGuardRef.current;
        const previousScope =
          guard?.action === apply ? guard.scopeToRestore : undefined;
        if (guard?.action === apply) {
          pendingCategoryGuardRef.current = null;
        }
        if (initialCategoryRef.current !== initialCategory) return;
        promptedInitialCategoryRef.current = undefined;
        scopeBeforeNavigationRef.current = undefined;
        onNavigationChange?.({
          category: activeCategory,
          ...(previousScope ? { scope: previousScope } : {}),
        });
      };
      const changesScope =
        Boolean(initialScope) && resolveScope(initialScope) !== scope;
      if (
        modelDirtyRef.current &&
        !(initialCategory === 'Model' && !changesScope)
      ) {
        promptedInitialCategoryRef.current = initialCategory;
        pendingCategoryGuardRef.current = {
          action: apply,
          target: initialCategory,
          scopeToRestore:
            carriedScope ??
            (changesScope ? scopeBeforeNavigationRef.current : undefined),
        };
        scopeBeforeNavigationRef.current = undefined;
        guardNavigation(apply, cancelPrompt);
      } else {
        apply();
      }
      return;
    }
    if (!categories.some((category) => category.id === activeCategory)) {
      if (
        initialScope &&
        initialScope !== scope &&
        buildCategories(resolveScope(initialScope)).some(
          (category) => category.id === activeCategory,
        )
      ) {
        return;
      }
      const preferred =
        initialCategory &&
        categories.some((category) => category.id === initialCategory)
          ? initialCategory
          : categories[0]!.id;
      if (preferred === initialCategory) {
        appliedInitialCategoryRef.current = initialCategory;
      }
      scopeBeforeNavigationRef.current = undefined;
      setActiveCategory(preferred);
    }
  }, [
    activeCategory,
    buildCategories,
    categories,
    guardNavigation,
    initialCategory,
    initialScope,
    onNavigationChange,
    resolveScope,
    scope,
    showInitialLoading,
    withdrawNavigation,
  ]);

  // A deep link this panel cannot show must not linger in the URL. This lives
  // outside the selection fallback above because the real app hydrates
  // asynchronously: the fallback runs once while descriptors are still loading
  // (too early to repair) and by the time they arrive the selected category is
  // already valid, so that branch is never entered again.
  useEffect(() => {
    if (!initialCategory || showInitialLoading) return;
    if (categories.length === 0) {
      // Nothing can be shown at all (the host excluded every item).
      scopeBeforeNavigationRef.current = undefined;
      onNavigationChange?.({ category: undefined });
      return;
    }
    if (!activeCategory) return;
    if (categories.some((category) => category.id === initialCategory)) return;
    if (
      initialScope &&
      initialScope !== scope &&
      buildCategories(resolveScope(initialScope)).some(
        (category) => category.id === initialCategory,
      )
    ) {
      return;
    }
    scopeBeforeNavigationRef.current = undefined;
    onNavigationChange?.({ category: activeCategory });
  }, [
    activeCategory,
    buildCategories,
    categories,
    initialCategory,
    initialScope,
    onNavigationChange,
    resolveScope,
    scope,
    showInitialLoading,
  ]);

  const globalAlert = useMemo(
    () =>
      resolveSettingsGlobalAlert({
        error,
        showInitialLoading,
        warnings: status?.warnings,
        t,
      }),
    [error, showInitialLoading, status?.warnings, t],
  );

  useEffect(() => {
    // Reset when the slot is taken by a different alert too: otherwise a
    // persistent warning between a dismissal and the same error returning
    // would keep the old key and suppress that error permanently.
    if (dismissedAlertKey !== null && dismissedAlertKey !== globalAlert?.key) {
      setDismissedAlertKey(null);
    }
  }, [dismissedAlertKey, globalAlert]);

  // Busy and error state belong to the scope the write was issued for, so a
  // failed or in-flight workspace save cannot disable or annotate the same
  // key's User row after a scope switch. Same shape as restartPendingKeys.
  const setFieldError = useCallback(
    (key: string, nextError: string, local = false) => {
      const scopedKey = `${scope}:${key}`;
      setFieldErrors((current) =>
        current[scopedKey]?.message === nextError &&
        Boolean(current[scopedKey]?.local) === local
          ? current
          : { ...current, [scopedKey]: { message: nextError, local } },
      );
    },
    [scope],
  );

  const clearFieldError = useCallback(
    (key: string) => {
      const scopedKey = `${scope}:${key}`;
      setFieldErrors((current) => {
        if (!(scopedKey in current)) return current;
        const next = { ...current };
        delete next[scopedKey];
        return next;
      });
    },
    [scope],
  );

  const clearLocalFieldError = useCallback((scopedKey: string) => {
    setFieldErrors((current) => {
      if (!current[scopedKey]?.local) return current;
      const next = { ...current };
      delete next[scopedKey];
      return next;
    });
  }, []);

  const startKeyWork = useCallback(
    (key: string): boolean => {
      const scopedKey = `${scope}:${key}`;
      if (inFlightKeysRef.current.has(scopedKey)) return false;
      inFlightKeysRef.current.add(scopedKey);
      setBusyKeys((current) => {
        const next = new Set(current);
        next.add(scopedKey);
        return next;
      });
      return true;
    },
    [scope],
  );

  const finishKeyWork = useCallback(
    (key: string) => {
      const scopedKey = `${scope}:${key}`;
      inFlightKeysRef.current.delete(scopedKey);
      setBusyKeys((current) => {
        if (!current.has(scopedKey)) return current;
        const next = new Set(current);
        next.delete(scopedKey);
        return next;
      });
    },
    [scope],
  );

  const updateRestartPending = useCallback(
    (key: string, result: DaemonSettingUpdateResult | undefined) => {
      const requiresRestart = result?.requiresRestart;
      if (
        key !== LANGUAGE_SETTING_KEY &&
        (requiresRestart === true ||
          (key === 'experimental.generatedUi' && requiresRestart === false))
      ) {
        const restartKey = `${scope}:${key}`;
        setRestartPendingKeys((current) => {
          const next = new Set(current);
          if (requiresRestart) next.add(restartKey);
          else {
            next.delete(restartKey);
            if (result?.restartCheckCoversAllWorkspaces === true) {
              next.delete(`user:${key}`);
            }
          }
          return next;
        });
      }
    },
    [scope],
  );

  const handleSetValue = useCallback(
    (key: string, value: unknown, onSaved?: () => void): Promise<boolean> => {
      if (!startKeyWork(key)) return Promise.resolve(false);
      clearFieldError(key);
      return setValue(scope, key, value)
        .then(async (result) => {
          onSaved?.();
          try {
            await reload();
          } catch {
            // reload failure is non-fatal — the value was already saved
          }
          updateRestartPending(key, result);
          return true;
        })
        .catch((err: unknown) => {
          setFieldError(key, err instanceof Error ? err.message : String(err));
          return false;
        })
        .finally(() => finishKeyWork(key));
    },
    [
      clearFieldError,
      finishKeyWork,
      reload,
      scope,
      setFieldError,
      setValue,
      startKeyWork,
      updateRestartPending,
    ],
  );

  const handleUnsetValue = useCallback(
    (key: string) => {
      if (!unsetValue || unsetUnsupported) return;
      if (!startKeyWork(key)) return;
      clearFieldError(key);
      const resetOwner = captureResetOwner?.();
      unsetValue(scope, key)
        .then(async (result) => {
          let refreshed: DaemonWorkspaceSettingsStatus | undefined;
          try {
            refreshed = await reload();
          } catch {
            // reload failure is non-fatal — the override was already removed
          }
          const resetSetting = refreshed?.settings.find(
            (setting) => setting.key === key,
          );
          const effective = resetSetting?.values.effective;
          const userEffective = resetSetting
            ? userLevelEffective(resetSetting)
            : undefined;
          onSettingReset?.(
            key,
            scope,
            effective,
            isSecondaryWorkspace,
            userEffective,
            resetOwner,
          );
          updateRestartPending(key, result);
        })
        .catch((err: unknown) => {
          if (isHttpUnsupportedStatus(err)) {
            setUnsetUnsupported(true);
            setFieldError(key, t('settings.reset.unsupported'));
            return;
          }
          setFieldError(key, err instanceof Error ? err.message : String(err));
        })
        .finally(() => finishKeyWork(key));
    },
    [
      captureResetOwner,
      clearFieldError,
      finishKeyWork,
      isSecondaryWorkspace,
      onSettingReset,
      reload,
      scope,
      setFieldError,
      startKeyWork,
      t,
      unsetUnsupported,
      unsetValue,
      updateRestartPending,
    ],
  );

  const modifiedCount = useMemo(
    () =>
      countModifiedSettings(categories, scope, workspaceSettingsWritable) +
      modelDefaults.controller.modifiedKeys.size +
      Number(managedDraftDirty),
    [
      categories,
      managedDraftDirty,
      modelDefaults.controller.modifiedKeys.size,
      scope,
      workspaceSettingsWritable,
    ],
  );

  const filteredCategories = useMemo(
    () =>
      filterSettingsPageCategories({
        categories,
        isFiltering,
        scope,
        workspaceSettingsWritable,
        modifiedOnly,
        normalizedQuery,
        liveSetup,
        modelManagementFilterMatch: modelDefaults.filterMatch,
        t,
        hasAppearance,
        localAppearance,
      }),
    [
      categories,
      isFiltering,
      liveSetup,
      modelDefaults.filterMatch,
      modifiedOnly,
      normalizedQuery,
      scope,
      t,
      workspaceSettingsWritable,
      hasAppearance,
      localAppearance,
    ],
  );

  const filteredTotalCount = useMemo(
    () =>
      countFilteredCategoryItems(filteredCategories, modelDefaults.filterMatch),
    [filteredCategories, modelDefaults.filterMatch],
  );

  const pendingRestartLabels = useMemo(
    () =>
      collectPendingRestartLabels(
        restartPendingKeys,
        settings,
        t,
        formatSettingLabel,
      ),
    [restartPendingKeys, settings, t],
  );

  const activeGroup =
    categories.find((category) => category.id === activeCategory) ??
    categories[0];

  const {
    activeRows,
    sessionDefaultRows,
    auxiliaryRows,
    splitModelSections,
    advancedRows,
    showModelManagement,
    showArchivedSessions,
    showConnections,
    showWorkspaceDirectories,
    showDesktopConversations,
  } = selectSettingsCategoryView(
    activeGroup,
    modelManagementSectionProps,
    modelPreferencesWorkspaceCwd,
  );
  const mediaRows = auxiliaryRows.filter(
    (item) => item.type === 'setting' && MEDIA_MODEL_KEYS.has(item.setting.key),
  );
  const primaryRows = auxiliaryRows.length
    ? auxiliaryRows.filter((item) => !mediaRows.includes(item))
    : activeRows;

  const showScopeTabs =
    activeGroup?.id !== 'Connections' && !showArchivedSessions;
  const showFilterToolbar =
    Boolean(activeGroup) && showScopeTabs && !showInitialLoading;
  const showFilteredResults = Boolean(
    activeGroup && isFiltering && showFilterToolbar,
  );

  const changeSearchQuery = useCallback(
    (next: string) => setSearchQuery(next),
    [],
  );
  const changeModifiedOnly = useCallback(
    (next: boolean) => setModifiedOnly(next),
    [],
  );
  const clearFilters = useCallback(() => {
    setSearchQuery('');
    setModifiedOnly(false);
  }, []);

  const handleScopeChange = useCallback(
    (nextScope: Scope) => {
      // Mark the user-chosen scope as applied so echoing it back through
      // initialScope does not trigger the deep-link clamp on a deliberate
      // manual switch (e.g. inspecting Workspace settings in standalone).
      appliedInitialScopeRef.current = nextScope;
      // No bulk error clear here: errors are keyed by the scope that issued
      // the write, so they cannot bleed into the other scope's rows, and a
      // failure that lands after the user left must still be visible when
      // they come back rather than being silently discarded.
      setScope(nextScope);
      const nextCategories = buildCategories(nextScope);
      if (
        hasManualCategorySelectionRef.current &&
        nextCategories.some((category) => category.id === activeCategory)
      ) {
        onNavigationChange?.({ scope: nextScope });
        return;
      }
      // The next scope no longer offers the active category (e.g. the
      // workspace-only Workspace group). Emit the resolved fallback
      // category (or undefined to clear when none remain) so the URL never
      // claims a hidden category.
      const resolved =
        initialCategory &&
        nextCategories.some((category) => category.id === initialCategory)
          ? initialCategory
          : nextCategories[0]?.id;
      if (resolved) setActiveCategory(resolved);
      onNavigationChange?.({ scope: nextScope, category: resolved });
    },
    [activeCategory, buildCategories, initialCategory, onNavigationChange],
  );

  const handledFocusNonceRef = useRef<number | undefined>(undefined);
  const promptedFocusNonceRef = useRef<number | undefined>(undefined);
  const pendingFocusNonceRef = useRef<number | undefined>(undefined);
  const pendingFocusActionRef = useRef<(() => void) | null>(null);
  // A palette jump queues a focus action in addition to the category change.
  // The host can replace the route while keeping the same focus nonce.
  useEffect(() => {
    const pending = pendingFocusActionRef.current;
    if (pending) {
      withdrawNavigation(pending);
      pendingFocusActionRef.current = null;
      if (pendingFocusNonceRef.current !== undefined) {
        handledFocusNonceRef.current = pendingFocusNonceRef.current;
      }
      if (promptedFocusNonceRef.current === pendingFocusNonceRef.current) {
        promptedFocusNonceRef.current = undefined;
      }
      pendingFocusNonceRef.current = undefined;
    }
  }, [focusRequest?.nonce, initialCategory, initialScope, withdrawNavigation]);
  const [focusApplyToken, setFocusApplyToken] = useState(0);
  const highlightTimerRef = useRef<number | undefined>(undefined);
  const highlightedNodeRef = useRef<HTMLElement | null>(null);
  useEffect(
    () => () => {
      if (highlightTimerRef.current !== undefined) {
        window.clearTimeout(highlightTimerRef.current);
      }
      highlightedNodeRef.current?.removeAttribute('data-settings-focused');
    },
    [],
  );
  useEffect(() => {
    if (
      !focusRequest ||
      focusRequest.nonce === handledFocusNonceRef.current ||
      focusRequest.nonce === promptedFocusNonceRef.current
    ) {
      return;
    }
    const apply = () => {
      promptedFocusNonceRef.current = undefined;
      pendingFocusActionRef.current = null;
      pendingFocusNonceRef.current = undefined;
      scopeBeforeNavigationRef.current = undefined;
      setSearchQuery('');
      setModifiedOnly(false);
      appliedInitialCategoryRef.current = undefined;
      appliedInitialScopeRef.current = undefined;
      if (initialScope) {
        setScope(resolveScope(initialScope));
      }
      if (
        initialCategory &&
        categories.some((category) => category.id === initialCategory)
      ) {
        appliedInitialCategoryRef.current = initialCategory;
        promptedInitialCategoryRef.current = undefined;
        setActiveCategory(initialCategory);
      }
      setFocusApplyToken((value) => value + 1);
    };
    const changesScope =
      Boolean(initialScope) && resolveScope(initialScope) !== scope;
    const changesCategory =
      Boolean(initialCategory) &&
      initialCategory !== activeCategory &&
      initialCategory !== 'Model' &&
      categories.some((category) => category.id === initialCategory);
    if (modelDirtyRef.current && (changesCategory || changesScope)) {
      promptedFocusNonceRef.current = focusRequest.nonce;
      const previousScope =
        scopeBeforeNavigationRef.current ??
        (initialScope && resolveScope(initialScope) !== scope
          ? scope
          : undefined);
      const categoryGuardPending =
        Boolean(initialCategory) &&
        initialCategory !== appliedInitialCategoryRef.current;
      const cancelFocus =
        !categoryGuardPending && previousScope
          ? () => {
              pendingFocusActionRef.current = null;
              pendingFocusNonceRef.current = undefined;
              scopeBeforeNavigationRef.current = undefined;
              setScope(previousScope);
              onNavigationChange?.({
                ...(initialCategory ? { category: initialCategory } : {}),
                scope: previousScope,
              });
            }
          : undefined;
      pendingFocusActionRef.current = apply;
      pendingFocusNonceRef.current = focusRequest.nonce;
      guardNavigation(apply, cancelFocus);
      return;
    }
    apply();
  }, [
    activeCategory,
    categories,
    focusRequest,
    guardNavigation,
    initialCategory,
    initialScope,
    onNavigationChange,
    resolveScope,
    scope,
  ]);

  const showAutofixPrCard =
    activeGroup?.id === 'Daemon' &&
    hasAutofixPrSettingsDescriptors(settings) &&
    isItemVisible('builtin:local-control', presentation);

  const focusTargetInAdvanced = Boolean(
    focusRequest &&
      advancedRows.some(
        (item) =>
          item.type === 'setting' &&
          `setting:${item.setting.key}` === focusRequest.targetId,
      ),
  );

  useEffect(() => {
    if (
      !focusRequest ||
      focusRequest.nonce === handledFocusNonceRef.current ||
      focusRequest.nonce === promptedFocusNonceRef.current
    ) {
      return;
    }
    if (showInitialLoading) return;
    if (initialScope && scope !== resolveScope(initialScope)) {
      return;
    }
    if (
      initialCategory &&
      categories.some((category) => category.id === initialCategory) &&
      activeCategory !== initialCategory
    ) {
      return;
    }
    const { targetId, nonce } = focusRequest;
    if (focusTargetInAdvanced && !advancedOpen) {
      setAdvancedOpen(true);
      return;
    }
    const findTarget = (): HTMLElement | null => {
      const root = containerRef.current;
      if (!root) return null;
      const nodes = Array.from(
        root.querySelectorAll<HTMLElement>('[data-settings-focus-id]'),
      );
      const exact = nodes.find(
        (node) => node.dataset['settingsFocusId'] === targetId,
      );
      if (exact) return exact;
      if (targetId.startsWith('setting:serve.sessionPrWatch.')) {
        return (
          nodes.find(
            (node) => node.dataset['settingsFocusId'] === 'card:autofix-pr',
          ) ?? null
        );
      }
      return null;
    };

    const rafId = window.requestAnimationFrame(() => {
      const target = findTarget();
      if (!target) return;
      handledFocusNonceRef.current = nonce;
      if (highlightedNodeRef.current && highlightedNodeRef.current !== target) {
        highlightedNodeRef.current.removeAttribute('data-settings-focused');
      }
      if (highlightTimerRef.current !== undefined) {
        window.clearTimeout(highlightTimerRef.current);
      }
      highlightedNodeRef.current = target;
      if (typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
      const focusable = target.querySelector<HTMLElement>(
        'input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), [role="switch"]:not([aria-disabled="true"]), [role="combobox"]:not([aria-disabled="true"])',
      );
      if (focusable) {
        focusable.focus({ preventScroll: true });
      } else {
        target.setAttribute('tabindex', '-1');
        target.focus({ preventScroll: true });
      }
      target.setAttribute('data-settings-focused', 'true');
      highlightTimerRef.current = window.setTimeout(() => {
        target.removeAttribute('data-settings-focused');
        if (highlightedNodeRef.current === target) {
          highlightedNodeRef.current = null;
        }
        highlightTimerRef.current = undefined;
      }, 1800);
    });

    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [
    activeCategory,
    advancedOpen,
    categories,
    focusApplyToken,
    focusRequest,
    focusTargetInAdvanced,
    initialCategory,
    initialScope,
    modifiedOnly,
    resolveScope,
    scope,
    searchQuery,
    showAutofixPrCard,
    showInitialLoading,
  ]);

  const codexAvailable =
    scope === 'workspace' &&
    Boolean(codexDiagnostics) &&
    isItemVisible('builtin:local-control', presentation);
  const showCodex = activeGroup?.id === 'Daemon' && codexAvailable;
  const codexSearchMatch =
    codexAvailable &&
    !modifiedOnly &&
    normalizedQuery.length > 0 &&
    matchesCodexDiagnosticsQuery(normalizedQuery, t);
  const managedDefaultsAvailable = Boolean(
    managedProvider?.modelPreferences &&
      categories.some((group) =>
        group.items.some((item) => item.type === 'model-management'),
      ),
  );
  const managedModifiedMatch =
    managedDefaultsAvailable &&
    modifiedOnly &&
    managedDraftDirty &&
    (!normalizedQuery || matchesManagedDefaults(normalizedQuery, t));
  const managedSearchMatch =
    managedDefaultsAvailable &&
    !modifiedOnly &&
    !!normalizedQuery &&
    matchesManagedDefaults(normalizedQuery, t);
  const managedFilterMatch = managedModifiedMatch || managedSearchMatch;
  const searchResultCount =
    filteredTotalCount + Number(codexSearchMatch) + Number(managedFilterMatch);
  const managedCardVisible = Boolean(
    managedProvider?.modelPreferences &&
      (showFilteredResults ? managedFilterMatch : showModelManagement),
  );
  useEffect(() => {
    if (managedCardVisible) setManagedCardMounted(true);
  }, [managedCardVisible]);
  const showCodexCard =
    Boolean(codexDiagnostics) &&
    (showFilteredResults ? codexSearchMatch : showCodex);
  const hasVisibleCategoryContent =
    activeRows.length > 0 ||
    showCodex ||
    showAutofixPrCard ||
    Boolean(showModelManagement && hasModelManagement) ||
    Boolean(showConnections && connections) ||
    Boolean(showArchivedSessions) ||
    Boolean(showWorkspaceDirectories && workspaceDirectoriesSection) ||
    Boolean(showDesktopConversations && desktopConversationsSection);

  const rowItemProps = {
    scope,
    settingsId,
    workspaceSettingsWritable,
    liveSetup,
    hasConnectionsCategory,
    onOpenDaemonStatus,
    onSelectCategory: performSelectCategory,
    onGuardNavigation: guardNavigation,
    modelValueLookup: modelManagementSectionProps,
    categoryButtonRefs,
    chatWidthMode,
    onChatWidthModeChange,
    fieldErrors,
    busyKeys,
    onSetValue: handleSetValue,
    onUnsetValue: handleUnsetValue,
    setFieldError,
    clearFieldError,
    clearLocalFieldError,
    canUnset: Boolean(unsetValue),
    unsetUnsupported,
    onLanguageChange,
    onOutputLanguageChange,
    onSubDialog,
    onThemeChange,
    hasAppearance,
    localAppearance,
    workspaceRecapWritable: settingsState.workspaceRecapWritable,
    voiceModel: settings.find((setting) => setting.key === 'voiceModel'),
  };
  const renderRow = (item: SettingsPageItem, index: number) => (
    <SettingsPageRowItem
      key={settingsPageItemKey(item, scope)}
      {...rowItemProps}
      item={item}
      index={index}
    />
  );

  return (
    <div
      ref={containerRef}
      className={
        embedded
          ? 'flex min-h-0 flex-1 flex-col text-sm text-foreground'
          : 'flex max-w-[min(var(--chat-regular-content-width,1000px),calc(100vw-64px))] flex-col overflow-hidden rounded-xl border border-border bg-background text-sm text-foreground'
      }
      data-keyboard-scope
    >
      {modelDefaults.overlays}
      {!embedded && (
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-balance">
              {t('settings.title')}
            </h2>
            <div className="mt-0.5 text-xs text-muted-foreground">
              {t(
                scope === 'workspace'
                  ? 'settings.scope.workspace'
                  : 'settings.scope.user',
              )}
            </div>
          </div>
        </div>
      )}

      {globalAlert && dismissedAlertKey !== globalAlert.key && (
        <Alert variant={globalAlert.variant} className="mx-4 mt-3 w-auto">
          {showInitialLoading && !error && <Spinner />}
          <AlertDescription>{globalAlert.text}</AlertDescription>
          {globalAlert.dismissible && (
            <AlertAction>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t('common.close')}
                onClick={() => setDismissedAlertKey(globalAlert.key)}
              >
                <XIcon aria-hidden="true" />
              </Button>
            </AlertAction>
          )}
        </Alert>
      )}

      <Tabs
        value={scope}
        className="flex min-h-0 flex-1 flex-col gap-0"
        onValueChange={(next) => handleScopeChange(next as Scope)}
      >
        <SettingsFilterToolbar
          showScopeTabs={showScopeTabs}
          scope={scope}
          workspaceControl={modelDefaults.guardedWorkspaceControl}
          modelDirtyCounts={modelDefaults.controller.dirtyCounts}
          restartPending={restartPending}
          pendingRestartLabels={pendingRestartLabels}
          selectedLanguage={selectedLanguage}
          showFilterToolbar={showFilterToolbar}
          searchQuery={searchQuery}
          onSearchQueryChange={changeSearchQuery}
          modifiedOnly={modifiedOnly}
          onToggleModifiedOnly={() => changeModifiedOnly(!modifiedOnly)}
          modifiedCount={modifiedCount}
          presentation={presentation}
        />

        <TabsContent
          value={scope}
          forceMount
          className="grid min-h-0 flex-1 grid-cols-[190px_minmax(0,1fr)] outline-none max-md:grid-cols-1 max-md:grid-rows-[auto_minmax(0,1fr)]"
        >
          <SettingsCategoryNav
            categories={categories}
            activeCategory={activeCategory}
            isFiltering={isFiltering}
            scope={scope}
            workspaceSettingsWritable={workspaceSettingsWritable}
            hasDirtyModelDefaults={
              modelDefaults.controller.totalDirty > 0 || managedDraftDirty
            }
            onSelectCategory={selectCategory}
            categoryButtonRefs={categoryButtonRefs}
          />

          <section className="min-h-0 min-w-0 overflow-y-auto bg-background p-5 max-md:p-3">
            {!loading && !activeGroup && (
              <Empty className="min-h-60">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <Settings2Icon />
                  </EmptyMedia>
                  <EmptyTitle>{t('settings.empty')}</EmptyTitle>
                </EmptyHeader>
              </Empty>
            )}
            {showFilteredResults && (
              <div className="mx-auto mb-4 w-full max-w-5xl">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span role="status" aria-live="polite" aria-atomic="true">
                    {t('settings.search.resultsCount', {
                      count: searchResultCount,
                    })}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={clearFilters}
                  >
                    {t('settings.search.clearFilters')}
                  </Button>
                </div>
              </div>
            )}
            {codexAvailable && codexDiagnostics && (
              <div
                className={
                  showCodexCard ? 'mx-auto mb-4 w-full max-w-5xl' : 'hidden'
                }
                data-codex-diagnostics-slot=""
              >
                <Card>
                  <CardContent className="p-4">{codexDiagnostics}</CardContent>
                </Card>
              </div>
            )}
            {managedProvider && (managedCardVisible || managedCardMounted) && (
              <div
                className={
                  managedCardVisible
                    ? 'mx-auto w-full max-w-5xl not-empty:mb-4'
                    : 'hidden'
                }
              >
                <ManagedSettingsDraftContext.Provider
                  value={managedDraftContext}
                >
                  <ManagedModelPreferences
                    provider={managedProvider}
                    query={normalizedQuery}
                    hidden={!managedCardVisible}
                  />
                </ManagedSettingsDraftContext.Provider>
              </div>
            )}
            {showFilteredResults && (
              <div className="mx-auto w-full max-w-5xl space-y-4">
                {searchResultCount === 0 ? (
                  <Empty className="min-h-60">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <SearchIcon />
                      </EmptyMedia>
                      <EmptyTitle>
                        {modifiedOnly && !normalizedQuery
                          ? t('settings.filter.noModified', {
                              scope: t(
                                scope === 'workspace'
                                  ? 'settings.scope.workspace'
                                  : 'settings.scope.user',
                              ),
                            })
                          : t('settings.search.noResults')}
                      </EmptyTitle>
                    </EmptyHeader>
                    <EmptyContent>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={clearFilters}
                      >
                        {t('settings.search.clearFilters')}
                      </Button>
                    </EmptyContent>
                  </Empty>
                ) : (
                  filteredCategories.map((group) => {
                    const rowItems = group.items.filter(
                      (item) => item.type !== 'model-management',
                    );
                    const hasModelMgmt = rowItems.length !== group.items.length;
                    return (
                      <div key={group.id} className="space-y-4">
                        {hasModelMgmt && modelManagementSectionProps && (
                          <ModelManagementSection
                            {...modelManagementSectionProps}
                            workspaceSettings={
                              modelManagementSectionProps.workspaceSettings ??
                              settingsState.settings
                            }
                            defaults={modelDefaults.defaultsState}
                            defaultsController={modelDefaults.controller}
                            externalQuery={
                              modelDefaults.filterMatch?.kind === 'model'
                                ? searchQuery
                                : undefined
                            }
                            modifiedOnly={modifiedOnly}
                          />
                        )}
                        {rowItems.length > 0 && (
                          <Card>
                            <CardHeader>
                              <CardTitle className="flex items-center gap-2">
                                <CategoryIcon category={group.id} />
                                <span>{group.label}</span>
                                <span className="text-xs font-normal tabular-nums text-muted-foreground">
                                  {rowItems.length}
                                </span>
                              </CardTitle>
                            </CardHeader>
                            <CardContent className="-mb-(--card-spacing) p-0">
                              <FieldGroup className="gap-0">
                                {rowItems.map(renderRow)}
                              </FieldGroup>
                            </CardContent>
                          </Card>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            )}
            {activeGroup && !showFilteredResults && (
              <div className="mx-auto w-full max-w-5xl">
                {showModelManagement && modelManagementSectionProps && (
                  <div
                    data-settings-focus-id="card:model-management"
                    className={`${activeRows.length > 0 ? 'mb-4 ' : ''}transition-colors data-[settings-focused=true]:rounded-lg data-[settings-focused=true]:ring-2 data-[settings-focused=true]:ring-primary/40`}
                  >
                    <ModelManagementSection
                      {...modelManagementSectionProps}
                      workspaceSettings={
                        modelManagementSectionProps.workspaceSettings ??
                        settingsState.settings
                      }
                      defaults={modelDefaults.defaultsState}
                      defaultsController={modelDefaults.controller}
                    />
                  </div>
                )}
                {sessionDefaultRows.length > 0 && (
                  <Card
                    className={
                      auxiliaryRows.length > 0 || advancedRows.length > 0
                        ? 'mb-4 gap-0'
                        : 'gap-0'
                    }
                  >
                    <CardHeader className="border-b">
                      <CardTitle className="flex items-center gap-2">
                        <CategoryIcon category={activeGroup.id} />
                        {t('settings.models.sessionDefaults')}
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="-mb-(--card-spacing) p-0">
                      <FieldGroup className={MODEL_FIELDS}>
                        {sessionDefaultRows.map(renderRow)}
                      </FieldGroup>
                    </CardContent>
                  </Card>
                )}
                {(splitModelSections
                  ? auxiliaryRows.length > 0 || advancedRows.length > 0
                  : activeRows.length > 0) && (
                  <Card
                    className={
                      splitModelSections
                        ? auxiliaryRows.length === 0
                          ? 'py-0'
                          : 'gap-0'
                        : undefined
                    }
                  >
                    {(!splitModelSections || auxiliaryRows.length > 0) && (
                      <CardHeader
                        className={splitModelSections ? 'border-b' : undefined}
                      >
                        <CardTitle className="flex items-center gap-2">
                          <CategoryIcon category={activeGroup.id} />
                          {auxiliaryRows.length
                            ? t('settings.models.auxiliary')
                            : activeGroup.label}
                        </CardTitle>
                      </CardHeader>
                    )}
                    <CardContent
                      className={
                        !splitModelSections || auxiliaryRows.length > 0
                          ? '-mb-(--card-spacing) p-0'
                          : 'p-0'
                      }
                    >
                      {(!splitModelSections || auxiliaryRows.length > 0) && (
                        <FieldGroup
                          className={
                            splitModelSections ? MODEL_FIELDS : 'gap-0'
                          }
                        >
                          {primaryRows.map(renderRow)}
                          {mediaRows.length > 0 && primaryRows.length > 0 && (
                            <FieldSeparator className="mx-4 my-0 text-xs">
                              {t('settings.models.media')}
                            </FieldSeparator>
                          )}
                          {mediaRows.map(renderRow)}
                        </FieldGroup>
                      )}
                      {advancedRows.length > 0 && (
                        <Collapsible
                          open={advancedOpen}
                          onOpenChange={setAdvancedOpen}
                          className={
                            auxiliaryRows.length > 0 ? 'border-t' : undefined
                          }
                        >
                          <CollapsibleTrigger className="group flex min-h-11 w-full items-center justify-between px-5 text-sm font-medium max-md:px-4">
                            {t('settings.models.advanced')}
                            <ChevronDownIcon
                              aria-hidden
                              className="size-4 group-data-[state=open]:rotate-180"
                            />
                          </CollapsibleTrigger>
                          <CollapsibleContent>
                            <FieldGroup className={MODEL_FIELDS}>
                              {advancedRows.map(renderRow)}
                            </FieldGroup>
                          </CollapsibleContent>
                        </Collapsible>
                      )}
                    </CardContent>
                  </Card>
                )}
                {showAutofixPrCard && (
                  <div
                    data-settings-focus-id="card:autofix-pr"
                    className={`${activeRows.length > 0 ? 'mt-4 ' : ''}transition-colors data-[settings-focused=true]:rounded-lg data-[settings-focused=true]:ring-2 data-[settings-focused=true]:ring-primary/40`}
                  >
                    <AutofixPrSettingsCard
                      settings={settings}
                      scope={scope}
                      onSaveSetting={async (key, value) => {
                        const res = await setValue('user', key, value);
                        await reload().catch(() => {});
                        updateRestartPending(key, res);
                        return res;
                      }}
                      onSwitchToUserScope={() => {
                        hasManualCategorySelectionRef.current = true;
                        handleScopeChange('user');
                      }}
                      modelSuggestions={modelManagementSectionProps}
                    />
                  </div>
                )}
                {showConnections && connections}
                {showArchivedSessions && (
                  <div>
                    <h2 className="mb-4 flex items-center gap-2 text-base font-semibold">
                      <ArchiveIcon size={18} aria-hidden="true" />
                      {activeGroup.label}
                    </h2>
                    {archivedSessions}
                  </div>
                )}
                {showWorkspaceDirectories && workspaceDirectoriesSection}
                {showDesktopConversations && desktopConversationsSection}
                {!hasVisibleCategoryContent && (
                  <Empty className="border border-border bg-card py-12">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <CategoryIcon category={activeGroup.id} />
                      </EmptyMedia>
                      <EmptyTitle>
                        {t(
                          scope === 'workspace'
                            ? 'settings.scope.noWorkspaceSettingsInCategory'
                            : 'settings.scope.noSettingsInCategory',
                        )}
                      </EmptyTitle>
                    </EmptyHeader>
                    {scope === 'workspace' && showScopeTabs && (
                      <EmptyContent>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            hasManualCategorySelectionRef.current = true;
                            handleScopeChange('user');
                          }}
                        >
                          {t('settings.scope.switchToUser')}
                        </Button>
                      </EmptyContent>
                    )}
                  </Empty>
                )}
              </div>
            )}
          </section>
        </TabsContent>
      </Tabs>

      {!embedded && (
        <div className="border-t border-border px-5 py-3 text-xs text-muted-foreground">
          {t('settings.footer')}
        </div>
      )}
    </div>
  );
}
