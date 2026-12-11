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
  ActivityIcon,
  ArchiveIcon,
  BotIcon,
  CableIcon,
  DatabaseIcon,
  FileSearchIcon,
  FlaskConicalIcon,
  MonitorIcon,
  PaletteIcon,
  ServerIcon,
  Settings2Icon,
  ShieldIcon,
  SlidersHorizontalIcon,
  WrenchIcon,
  XIcon,
} from 'lucide-react';
import type {
  DaemonSettingDescriptor,
  DaemonSettingUpdateResult,
  DaemonWorkspaceSettingsStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  WEB_SHELL_LANGUAGES,
  languageLabel,
  languageSettingToWebShellLanguage,
  useI18n,
  type WebShellLanguage,
} from '../../i18n';
import { ArrowKeyHistoryContext } from '../../WebShellContexts';
import { useBrowserNotificationSettings } from '../../browser-turn-notifications';
import { LiveVoiceSettingsCard } from '../../live/LiveVoiceSettingsCard';
import type { UseLiveVoiceSetupResult } from '../../live/useLiveVoiceSetup';
import {
  WEB_SHELL_THEMES,
  WebShellThemeId,
  THEME_SETTING_KEY,
  LANGUAGE_SETTING_KEY,
  themeSettingToWebShellTheme,
  useTheme,
  webShellThemeToSettingValue,
  type WebShellTheme,
} from '../../themeContext';
import {
  ModelManagementSection,
  type ModelManagementProps,
} from './ModelManagementSection';
import { WorkspaceModelPreferencesSection } from './ModelPreferencesSection';
import { LocalControlSettingsCard } from './LocalControlSettingsCard';
import { OutputLanguageCombobox } from './OutputLanguageCombobox';
import { Alert, AlertAction, AlertDescription } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '../ui/empty';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldTitle,
} from '../ui/field';
import { Input } from '../ui/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Separator } from '../ui/separator';
import { Spinner } from '../ui/spinner';
import { Switch } from '../ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';

import {
  isItemVisible,
  isSettingVisible,
  OUTPUT_LANGUAGE_SETTING_KEY,
  type WebShellSettingsOptions,
} from '../../settings';

type ChatWidthMode = '1000' | 'wide';

interface SettingsMessageProps {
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
  /** Invoked when the user switches category or scope so URL state can sync. */
  onNavigationChange?: (next: { category?: string; scope?: Scope }) => void;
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
  liveSetup?: UseLiveVoiceSetupResult;
}

const SUB_DIALOG_KEYS = new Set([
  'advisorModel',
  'imageModel',
  'fastModel',
  'visionModel',
  'voiceModel',
  'modelFallbacks',
]);
const HIDDEN_SETTING_KEYS = new Set([
  'ui.allowedApprovalModes',
  'ui.hideTips',
  'ui.enableUserFeedback',
  // Compact behavior is fixed on in the web shell; the daemon schema still
  // carries the retired setting, so keep it hidden from the panel.
  'ui.compactMode',
  'mcpServers',
  'model.reasoningEffort',
  // Read by the composer to default new sessions to worktree mode; the
  // configuration surface is settings.json, not a panel row.
  'worktree.defaultForNewSessions',
]);
const LIVE_SETTING_KEYS = new Set([
  'experimental.liveVoice.enabled',
  'experimental.liveVoice.shortcut',
]);

type Scope = 'user' | 'workspace';

type Translator = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

function translateSettingText(
  t: Translator,
  key: string,
  fallback: string,
): string {
  const translated = t(key);
  return translated === key ? fallback : translated;
}

function formatSettingCategory(category: string, t: Translator): string {
  return translateSettingText(t, `settings.category.${category}`, category);
}

export function formatSettingLabel(
  setting: DaemonSettingDescriptor,
  t: Translator,
): string {
  return translateSettingText(
    t,
    `settings.label.${setting.key}`,
    setting.label,
  );
}

function formatSettingDescription(
  setting: DaemonSettingDescriptor,
  t: Translator,
): string | undefined {
  if (!setting.description) return undefined;
  return translateSettingText(
    t,
    `settings.description.${setting.key}`,
    setting.description,
  );
}

function formatSettingOption(
  setting: DaemonSettingDescriptor,
  value: unknown,
  label: string,
  t: Translator,
): string {
  return translateSettingText(
    t,
    `settings.option.${setting.key}.${String(value)}`,
    label,
  );
}

function formatValue(
  setting: DaemonSettingDescriptor,
  scope: Scope,
  t: Translator,
): string {
  const effective = resolveValue(setting, scope);
  if (effective === undefined || effective === null) return '';
  if (setting.key === 'advisorModel' && effective === '')
    return t('model.useMain');
  if (setting.key === 'imageModel' && effective === '')
    return t('model.disabled');
  if (setting.key === THEME_SETTING_KEY) {
    const theme = themeSettingToWebShellTheme(effective, WebShellThemeId.Dark);
    return t(`theme.${theme}`);
  }
  if (setting.key === LANGUAGE_SETTING_KEY) {
    const language = languageSettingToWebShellLanguage(effective);
    return language ? languageLabel(language) : String(effective);
  }
  if (setting.type === 'boolean')
    return effective === true
      ? t('settings.value.on')
      : t('settings.value.off');
  if (setting.type === 'enum' && setting.options) {
    const opt = setting.options.find((o) => o.value === effective);
    return opt
      ? formatSettingOption(setting, opt.value, opt.label, t)
      : String(effective);
  }
  const s = String(effective).replaceAll('\0', ' · ');
  return s.length > 24 ? `${s.slice(0, 21)}…` : s;
}

function scopeHasValue(
  setting: DaemonSettingDescriptor,
  scope: Scope,
): boolean {
  const val = scope === 'user' ? setting.values.user : setting.values.workspace;
  return val !== undefined;
}

/* Mirrors the native CLI's getScopeMessageForSetting(): "(Modified in X)"
   when only the other scope has a value, "(Also modified in X)" when both
   do. Returns the i18n key; undefined when the other scope is untouched. */
// Fallback sets for daemons older than descriptor `scopePolicy` metadata.
const LEGACY_USER_ONLY_SETTING_KEYS = new Set([
  'general.displayLanguage',
  'advisorModel',
  'advisorMaxUses',
  'tools.workflowsEnabled',
  'tools.lspEnabled',
  'goals.modelProposed',
  'serve.maxSessions',
]);

const LEGACY_TIGHTEN_ONLY_SETTING_KEYS = new Set([
  'tools.workflowNameOnly',
  'agents.crossSessionMessaging',
  'agents.crossSessionInbound',
]);

function isUserOnlySetting(setting: DaemonSettingDescriptor): boolean {
  return (
    setting.scopePolicy === 'user-only' ||
    (setting.scopePolicy === undefined &&
      LEGACY_USER_ONLY_SETTING_KEYS.has(setting.key))
  );
}

function isTightenOnlySetting(setting: DaemonSettingDescriptor): boolean {
  return (
    setting.scopePolicy === 'tighten-only' ||
    (setting.scopePolicy === undefined &&
      LEGACY_TIGHTEN_ONLY_SETTING_KEYS.has(setting.key))
  );
}

function scopeHintKey(
  setting: DaemonSettingDescriptor,
  scope: Scope,
): 'settings.modifiedIn' | 'settings.alsoModifiedIn' | undefined {
  if (isUserOnlySetting(setting)) return undefined;
  const otherHasValue =
    scope === 'workspace'
      ? setting.values.user !== undefined
      : setting.values.workspace !== undefined;
  if (!otherHasValue) return undefined;
  return scopeHasValue(setting, scope)
    ? 'settings.alsoModifiedIn'
    : 'settings.modifiedIn';
}

function resolveValue(setting: DaemonSettingDescriptor, scope: Scope): unknown {
  const scopeVal =
    scope === 'user' ? setting.values.user : setting.values.workspace;
  return scopeVal !== undefined ? scopeVal : setting.values.effective;
}

interface CategoryGroup {
  category: string;
  items: DaemonSettingDescriptor[];
}

const LOCAL_SETTING_IDS = {
  chatWidth: 'builtin:chat-width',
  arrowKeyHistory: 'builtin:arrow-key-history',
  browserNotifications: 'builtin:browser-notifications',
} as const;

type LocalSettingItem = {
  type: 'local';
  localKey: keyof typeof LOCAL_SETTING_IDS;
};

type SettingsPageItem =
  | { type: 'setting'; setting: DaemonSettingDescriptor }
  | LocalSettingItem
  | { type: 'local-control' }
  | { type: 'live' }
  | { type: 'connections' }
  | { type: 'archived-sessions' }
  | { type: 'workspace-directories' }
  | { type: 'desktop-conversations' }
  | { type: 'model-management' };

interface SettingsPageCategory {
  id: string;
  label: string;
  items: SettingsPageItem[];
}

function resolveDisplayCategory(setting: DaemonSettingDescriptor): string {
  if (setting.key.startsWith('review.')) return 'Review';
  if (setting.key === 'privacy.usageStatisticsEnabled') return 'General';
  return setting.category;
}

function groupByCategory(settings: DaemonSettingDescriptor[]): CategoryGroup[] {
  const map = new Map<string, DaemonSettingDescriptor[]>();
  for (const s of settings) {
    const category = resolveDisplayCategory(s);
    let group = map.get(category);
    if (!group) {
      group = [];
      map.set(category, group);
    }
    group.push(s);
  }
  return Array.from(map.entries()).map(([category, items]) => ({
    category,
    items,
  }));
}

function CategoryIcon({ category }: { category: string }) {
  const normalized = category.toLowerCase();
  const Icon =
    normalized === 'archived'
      ? ArchiveIcon
      : normalized === 'desktop'
        ? MonitorIcon
        : normalized === 'review'
          ? FileSearchIcon
          : normalized.includes('ui')
            ? PaletteIcon
            : normalized.includes('tool')
              ? WrenchIcon
              : normalized.includes('context')
                ? DatabaseIcon
                : normalized.includes('privacy')
                  ? ShieldIcon
                  : normalized.includes('model')
                    ? BotIcon
                    : normalized.includes('connection')
                      ? CableIcon
                      : normalized.includes('daemon')
                        ? ServerIcon
                        : normalized.includes('advanced')
                          ? SlidersHorizontalIcon
                          : normalized.includes('experimental')
                            ? FlaskConicalIcon
                            : Settings2Icon;
  return <Icon data-icon="inline-start" aria-hidden="true" />;
}

function SettingsRow({
  title,
  description,
  error,
  metadata,
  control,
}: {
  title: string;
  description?: string;
  error?: string;
  metadata?: ReactNode;
  control: ReactNode;
}) {
  return (
    <Field
      orientation="responsive"
      className="min-h-20 gap-6 px-5 py-4 max-md:min-h-0 max-md:gap-3 max-md:px-4 max-md:py-3.5"
    >
      <FieldContent className="min-w-0">
        <FieldTitle>
          {title}
          {metadata}
        </FieldTitle>
        {description && (
          <FieldDescription className="max-w-3xl">
            {description}
          </FieldDescription>
        )}
        {error && <FieldError>{error}</FieldError>}
      </FieldContent>
      <div className="flex min-w-0 justify-end max-md:justify-start">
        {control}
      </div>
    </Field>
  );
}

// A commit may be rejected (busy session, failed command). The saved value
// does not change in that case, so the draft has to be restored explicitly.
function applyCommitResult(result: unknown, restore: () => void): void {
  if (result && typeof (result as Promise<unknown>).then === 'function') {
    void (result as Promise<unknown>).then(
      (applied) => {
        if (applied === false) restore();
      },
      () => restore(),
    );
    return;
  }
  if (result === false) restore();
}

function SettingInput({
  name,
  label,
  type,
  value,
  minimum,
  maximum,
  disabled,
  invalid,
  onCommit,
  onValidationError,
  onClearError,
  placeholder,
  className = 'w-[min(80px,50vw)] max-md:w-full',
}: {
  name: string;
  label: string;
  type: 'number' | 'integer' | 'text';
  value: unknown;
  minimum?: number;
  maximum?: number;
  disabled: boolean;
  invalid?: boolean;
  onCommit: (value: unknown) => unknown;
  onValidationError: (message: string) => void;
  onClearError: () => void;
  placeholder?: string;
  className?: string;
}) {
  const { t } = useI18n();
  const currentValue = String(value ?? '');
  const [draft, setDraft] = useState(currentValue);
  const skipBlurCommitRef = useRef(false);

  useEffect(() => setDraft(currentValue), [currentValue]);

  const commit = (event?: React.FocusEvent<HTMLInputElement>) => {
    if (skipBlurCommitRef.current) {
      skipBlurCommitRef.current = false;
      return;
    }
    if (type !== 'text') {
      if (event?.currentTarget.validity?.badInput) {
        setDraft(currentValue);
        onValidationError(t('settings.invalidNumber'));
        return;
      }
      const trimmed = draft.trim();
      if (trimmed === currentValue.trim()) {
        setDraft(currentValue);
        onClearError();
        return;
      }
      const parsed = Number(trimmed);
      if (!trimmed || !Number.isFinite(parsed)) {
        setDraft(currentValue);
        onValidationError(t('settings.invalidNumber'));
        return;
      }
      if (type === 'integer' && !Number.isInteger(parsed)) {
        setDraft(currentValue);
        onValidationError(t('settings.invalidInteger'));
        return;
      }
      if (
        (minimum !== undefined && parsed < minimum) ||
        (maximum !== undefined && parsed > maximum)
      ) {
        setDraft(currentValue);
        if (minimum !== undefined && maximum !== undefined) {
          onValidationError(
            t('settings.numberOutOfRange', { min: minimum, max: maximum }),
          );
        } else if (minimum !== undefined) {
          onValidationError(t('settings.numberTooSmall', { min: minimum }));
        } else if (maximum !== undefined) {
          onValidationError(t('settings.numberTooLarge', { max: maximum }));
        }
        return;
      }
      onClearError();
      if (parsed !== value) {
        applyCommitResult(onCommit(parsed), () => setDraft(currentValue));
      } else {
        setDraft(currentValue);
      }
      return;
    }
    onClearError();
    if (draft !== currentValue) {
      applyCommitResult(onCommit(draft), () => setDraft(currentValue));
    }
  };

  return (
    <Input
      type={type === 'text' ? 'text' : 'number'}
      name={name}
      min={type !== 'text' ? minimum : undefined}
      max={type !== 'text' ? maximum : undefined}
      step={type === 'integer' ? 1 : type === 'number' ? 'any' : undefined}
      autoComplete="off"
      aria-label={label}
      aria-invalid={invalid || undefined}
      value={draft}
      disabled={disabled}
      placeholder={placeholder}
      className={className}
      onChange={(event) => {
        setDraft(event.target.value);
        onClearError();
      }}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
        if (event.key === 'Escape') {
          skipBlurCommitRef.current = true;
          setDraft(currentValue);
          onClearError();
          event.currentTarget.blur();
        }
      }}
    />
  );
}

export type FlatRow =
  | { type: 'header'; category: string }
  | { type: 'setting'; setting: DaemonSettingDescriptor }
  | LocalSettingItem;

/* Wraps around at both ends (matching the native CLI) while skipping
   category-header rows. Exported for tests. */

export function SettingsMessage({
  settingsState,
  presentation,
  onLanguageChange,
  onOutputLanguageChange,
  onSubDialog,
  onThemeChange,
  chatWidthMode,
  onChatWidthModeChange,
  modelManagementSectionProps,
  modelPreferencesWorkspaceCwd,
  connections,
  archivedSessions,
  workspaceDirectoriesSection,
  desktopConversationsSection,
  workspaceControl,
  embedded = false,
  initialCategory,
  initialScope,
  onNavigationChange,
  onOpenDaemonStatus,
  workspaceSettingsWritable = true,
}: SettingsMessageProps) {
  const settingsId = useId();
  const { language: selectedLanguage, t } = useI18n();
  const selectedTheme = useTheme();
  const arrowKeyHistory = useContext(ArrowKeyHistoryContext);
  const notifications = useBrowserNotificationSettings();
  const refreshNotificationPermission = notifications?.refreshPermission;
  useEffect(() => {
    refreshNotificationPermission?.();
  }, [refreshNotificationPermission]);
  const { status, settings, loading, error, reload, setValue, liveSetup } =
    settingsState;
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
  useEffect(() => {
    if (initialScope === appliedInitialScopeRef.current) return;
    appliedInitialScopeRef.current = initialScope;
    if (initialScope) {
      const resolved = resolveScope(initialScope);
      setScope(resolved);
      // Repair the URL when the clamp overrides the requested scope so a
      // reload or shared link does not keep claiming the unhonored tab.
      if (resolved !== initialScope) {
        onNavigationChange?.({ scope: resolved });
      }
    }
  }, [initialScope, resolveScope, onNavigationChange]);
  const [activeCategory, setActiveCategory] = useState('');
  const hasManualCategorySelectionRef = useRef(false);
  const appliedInitialCategoryRef = useRef<string | undefined>(undefined);
  const navRef = useRef<HTMLElement | null>(null);
  const categoryButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [navOverflow, setNavOverflow] = useState({ left: false, right: false });
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [fieldErrors, setFieldErrors] = useState<
    Readonly<Record<string, string>>
  >({});
  const [dismissedAlertKey, setDismissedAlertKey] = useState<string | null>(
    null,
  );
  const [restartPendingKeys, setRestartPendingKeys] = useState(
    () => new Set<string>(),
  );
  const restartPending = restartPendingKeys.size > 0;

  const hasArrowKeyHistory = arrowKeyHistory !== null;
  const hasNotifications = notifications !== undefined;
  const showInitialLoading = loading && !status;
  const buildCategories = useCallback(
    (forScope: Scope): SettingsPageCategory[] => {
      const visibleSettings = settings.filter((setting) => {
        if (HIDDEN_SETTING_KEYS.has(setting.key)) return false;
        if (LIVE_SETTING_KEYS.has(setting.key)) return false;
        if (forScope === 'workspace') {
          if (isUserOnlySetting(setting)) return false;
          if (setting.key === OUTPUT_LANGUAGE_SETTING_KEY) return false;
          if (
            !workspaceSettingsWritable &&
            (setting.key === LANGUAGE_SETTING_KEY ||
              setting.key === 'visionBridgeTimeoutMs')
          ) {
            return false;
          }
        }
        return true;
      });
      const groups: SettingsPageCategory[] = groupByCategory(
        visibleSettings,
      ).map((group) => ({
        id: group.category,
        label: formatSettingCategory(group.category, t),
        items: group.items.map((setting) => ({
          type: 'setting' as const,
          setting,
        })),
      }));
      const localItems: LocalSettingItem[] = [
        { type: 'local', localKey: 'chatWidth' },
      ];
      if (hasArrowKeyHistory) {
        localItems.push({ type: 'local', localKey: 'arrowKeyHistory' });
      }
      const uiGroup =
        groups.find((group) => group.id === 'UI') ??
        groups.find((group) =>
          group.items.some(
            (item) =>
              item.type === 'setting' && item.setting.key === THEME_SETTING_KEY,
          ),
        );
      if (uiGroup) {
        const themeIndex = uiGroup.items.findIndex(
          (item) =>
            item.type === 'setting' && item.setting.key === THEME_SETTING_KEY,
        );
        uiGroup.items.splice(themeIndex + 1, 0, ...localItems);
      } else {
        groups.push({
          id: 'UI',
          label: formatSettingCategory('UI', t),
          items: localItems,
        });
      }
      if (hasNotifications) {
        (uiGroup?.items ?? localItems).push({
          type: 'local',
          localKey: 'browserNotifications',
        });
      }
      if (liveSetup?.supported) {
        const experimental = groups.find(
          (group) => group.id === 'Experimental',
        );
        if (experimental) {
          experimental.items.unshift({ type: 'live' });
        } else {
          groups.push({
            id: 'Experimental',
            label: formatSettingCategory('Experimental', t),
            items: [{ type: 'live' }],
          });
        }
      }
      const daemon = groups.find((group) => group.id === 'Daemon');
      if (daemon) {
        daemon.items.unshift({ type: 'local-control' });
      } else {
        groups.push({
          id: 'Daemon',
          label: formatSettingCategory('Daemon', t),
          items: [{ type: 'local-control' }],
        });
      }
      if (modelManagementSectionProps && !showInitialLoading) {
        const model = groups.find((group) => group.id === 'Model');
        if (model) model.items.push({ type: 'model-management' });
        else
          groups.push({
            id: 'Model',
            label: formatSettingCategory('Model', t),
            items: [{ type: 'model-management' }],
          });
      }
      if (connections) {
        groups.push({
          id: 'Connections',
          label: formatSettingCategory('Connections', t),
          items: [{ type: 'connections' }],
        });
      }
      if (archivedSessions) {
        groups.push({
          id: 'Archived',
          label: formatSettingCategory('Archived', t),
          items: [{ type: 'archived-sessions' }],
        });
      }
      // Extra directories are a workspace-scope concept; the User tab has no
      // equivalent list to show.
      if (workspaceDirectoriesSection && forScope === 'workspace') {
        groups.push({
          id: 'Workspace',
          label: t('workspaceDirectories.title'),
          items: [{ type: 'workspace-directories' }],
        });
      }
      // The desktop Conversations root is a shell-level choice, not a daemon
      // workspace/user setting, so it shows under both scope tabs.
      if (desktopConversationsSection) {
        groups.push({
          id: 'Desktop',
          label: formatSettingCategory('Desktop', t),
          items: [{ type: 'desktop-conversations' }],
        });
      }
      return groups
        .map((group) => ({
          ...group,
          items: group.items.filter((item) => {
            if (item.type === 'setting') {
              return isSettingVisible(item.setting.key, presentation);
            }
            const id =
              item.type === 'local'
                ? LOCAL_SETTING_IDS[item.localKey]
                : item.type === 'live'
                  ? 'builtin:live-setup'
                  : item.type === 'local-control'
                    ? 'builtin:local-control'
                    : item.type === 'connections'
                      ? 'builtin:connections'
                      : item.type === 'archived-sessions'
                        ? 'builtin:archived-sessions'
                        : item.type === 'workspace-directories'
                          ? 'builtin:workspace-directories'
                          : item.type === 'desktop-conversations'
                            ? 'builtin:desktop-conversations'
                            : 'builtin:model-management';
            return isItemVisible(id, presentation);
          }),
        }))
        .filter((group) => group.items.length > 0);
    },
    [
      liveSetup,
      settings,
      t,
      hasArrowKeyHistory,
      hasNotifications,
      modelManagementSectionProps,
      connections,
      archivedSessions,
      workspaceDirectoriesSection,
      desktopConversationsSection,
      presentation,
      showInitialLoading,
      workspaceSettingsWritable,
    ],
  );
  const categories = useMemo(
    () => buildCategories(scope),
    [buildCategories, scope],
  );

  const categoryIdsKey = categories.map((category) => category.id).join('\0');
  const hasConnectionsCategory = categories.some(
    (category) => category.id === 'Connections',
  );

  const selectCategory = useCallback(
    (categoryId: string) => {
      // A manual click consumes any pending initialCategory so async loads
      // cannot snap the selection back to the initial deep link.
      appliedInitialCategoryRef.current = initialCategory;
      hasManualCategorySelectionRef.current = true;
      setActiveCategory(categoryId);
      onNavigationChange?.({ category: categoryId });
    },
    [initialCategory, onNavigationChange],
  );

  useEffect(() => {
    if (!initialCategory) {
      appliedInitialCategoryRef.current = undefined;
    }
    if (categories.length === 0) return;
    if (
      initialCategory &&
      initialCategory !== appliedInitialCategoryRef.current &&
      categories.some((category) => category.id === initialCategory)
    ) {
      appliedInitialCategoryRef.current = initialCategory;
      setActiveCategory(initialCategory);
      return;
    }
    if (!categories.some((category) => category.id === activeCategory)) {
      const preferred =
        initialCategory &&
        categories.some((category) => category.id === initialCategory)
          ? initialCategory
          : categories[0]!.id;
      if (preferred === initialCategory) {
        appliedInitialCategoryRef.current = initialCategory;
      }
      setActiveCategory(preferred);
    }
  }, [activeCategory, categories, initialCategory]);

  // A deep link this panel cannot show must not linger in the URL. This lives
  // outside the selection fallback above because the real app hydrates
  // asynchronously: the fallback runs once while descriptors are still loading
  // (too early to repair) and by the time they arrive the selected category is
  // already valid, so that branch is never entered again.
  useEffect(() => {
    if (!initialCategory || showInitialLoading) return;
    if (categories.length === 0) {
      // Nothing can be shown at all (the host excluded every item).
      onNavigationChange?.({ category: undefined });
      return;
    }
    if (!activeCategory) return;
    if (categories.some((category) => category.id === initialCategory)) return;
    onNavigationChange?.({ category: activeCategory });
  }, [
    activeCategory,
    categories,
    initialCategory,
    onNavigationChange,
    showInitialLoading,
  ]);

  const updateNavOverflow = useCallback(() => {
    const nav = navRef.current;
    if (!nav) return;
    if (nav.scrollWidth <= nav.clientWidth + 1) {
      setNavOverflow((prev) =>
        prev.left || prev.right ? { left: false, right: false } : prev,
      );
      return;
    }
    const first = nav.firstElementChild;
    const last = nav.lastElementChild;
    if (!first || !last) return;
    const navRect = nav.getBoundingClientRect();
    // Compare against the content box, not the border box: the nav's inline
    // padding would otherwise swallow any overflow smaller than the padding
    // and hide the cue while the strip is still scrollable.
    const style = window.getComputedStyle(nav);
    const contentLeft =
      navRect.left + (Number.parseFloat(style.paddingLeft) || 0);
    const contentRight =
      navRect.right - (Number.parseFloat(style.paddingRight) || 0);
    const firstRect = first.getBoundingClientRect();
    const lastRect = last.getBoundingClientRect();
    const left = Math.min(firstRect.left, lastRect.left) < contentLeft - 1;
    const right = Math.max(firstRect.right, lastRect.right) > contentRight + 1;
    setNavOverflow((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, []);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    updateNavOverflow();
    nav.addEventListener('scroll', updateNavOverflow, { passive: true });
    const observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(updateNavOverflow)
        : undefined;
    observer?.observe(nav);
    // Observe the pills too: a UI-language switch widens every label without
    // changing the nav's own box or the category ids, so only the buttons'
    // resize reveals the new overflow.
    for (const button of categoryButtonRefs.current.values()) {
      observer?.observe(button);
    }
    return () => {
      nav.removeEventListener('scroll', updateNavOverflow);
      observer?.disconnect();
    };
  }, [categoryIdsKey, updateNavOverflow]);

  useEffect(() => {
    if (!activeCategory) return;
    const button = categoryButtonRefs.current.get(activeCategory);
    if (button && typeof button.scrollIntoView === 'function') {
      button.scrollIntoView({ inline: 'center', block: 'nearest' });
    }
    updateNavOverflow();
  }, [activeCategory, categoryIdsKey, updateNavOverflow]);

  const globalAlert = useMemo(() => {
    if (error) {
      return {
        key: `error:${error.message}`,
        variant: 'destructive' as const,
        text: error.message,
        dismissible: true,
      };
    }
    if (status?.warnings?.length) {
      const text = status.warnings
        .map((w) =>
          t('settings.corrupted', {
            recovered: w.recovered ? 'true' : 'false',
          }),
        )
        .join('; ');
      return {
        key: `warning:${text}`,
        variant: 'default' as const,
        text,
        dismissible: true,
      };
    }
    if (showInitialLoading) {
      return {
        key: 'loading',
        variant: 'default' as const,
        text: t('settings.loading'),
        dismissible: false,
      };
    }
    return undefined;
  }, [error, showInitialLoading, status?.warnings, t]);

  useEffect(() => {
    // Reset when the slot is taken by a different alert too: otherwise a
    // persistent warning between a dismissal and the same error returning
    // would keep the old key and suppress that error permanently.
    if (dismissedAlertKey !== null && dismissedAlertKey !== globalAlert?.key) {
      setDismissedAlertKey(null);
    }
  }, [dismissedAlertKey, globalAlert]);

  const setFieldError = useCallback((key: string, nextError: string) => {
    setFieldErrors((current) =>
      current[key] === nextError ? current : { ...current, [key]: nextError },
    );
  }, []);

  const clearFieldError = useCallback((key: string) => {
    setFieldErrors((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, []);

  const handleSetValue = useCallback(
    (key: string, value: unknown, onSaved?: () => void): Promise<boolean> => {
      clearFieldError(key);
      setBusyKeys((current) => {
        if (current.has(key)) return current;
        const next = new Set(current);
        next.add(key);
        return next;
      });
      return setValue(scope, key, value)
        .then(async (result) => {
          onSaved?.();
          try {
            await reload();
          } catch {
            // reload failure is non-fatal — the value was already saved
          }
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
          return true;
        })
        .catch((err: unknown) => {
          setFieldError(key, err instanceof Error ? err.message : String(err));
          return false;
        })
        .finally(() => {
          setBusyKeys((current) => {
            if (!current.has(key)) return current;
            const next = new Set(current);
            next.delete(key);
            return next;
          });
        });
    },
    [clearFieldError, reload, scope, setFieldError, setValue],
  );

  const activeGroup =
    categories.find((category) => category.id === activeCategory) ??
    categories[0];

  const activeRows =
    activeGroup?.items.filter(
      (item) =>
        item.type !== 'model-management' &&
        item.type !== 'connections' &&
        item.type !== 'archived-sessions' &&
        item.type !== 'workspace-directories' &&
        item.type !== 'desktop-conversations',
    ) ?? [];
  const showModelManagement = activeGroup?.items.some(
    (item) => item.type === 'model-management',
  );
  const modelPreferencesCwd =
    showModelManagement &&
    modelManagementSectionProps &&
    modelPreferencesWorkspaceCwd;
  const showArchivedSessions = activeGroup?.id === 'Archived';
  const showConnections = activeGroup?.items.some(
    (item) => item.type === 'connections',
  );
  const showWorkspaceDirectories = activeGroup?.items.some(
    (item) => item.type === 'workspace-directories',
  );
  const showDesktopConversations = activeGroup?.items.some(
    (item) => item.type === 'desktop-conversations',
  );

  const renderSelect = (
    value: string,
    onChange: (value: string) => void,
    options: Array<{ value: string; label: string }>,
    ariaLabel: string,
    disabled = false,
  ) => (
    <Select value={value} disabled={disabled} onValueChange={onChange}>
      <SelectTrigger
        size="sm"
        aria-label={ariaLabel}
        className="w-[min(160px,50vw)] bg-background max-md:w-full"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper" align="end">
        <SelectGroup>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );

  const renderSettingControl = (
    setting: DaemonSettingDescriptor,
    unsetBadgeId: string | undefined,
  ) => {
    const value = resolveValue(setting, scope);
    const isBusy = busyKeys.has(setting.key);
    // User-scope settings are editable (this PR enables user-scope writes); the
    // daemon rejects disallowed keys regardless of scope.
    const disabled = isBusy;

    // Theme is a daemon-backed setting, so update both the live shell and the
    // settings API. Language is applied through the language callback (which
    // forwards the selected scope to the /language command). Both controls
    // reflect the value for the SELECTED scope, falling back to the live value.
    if (setting.key === THEME_SETTING_KEY) {
      return renderSelect(
        themeSettingToWebShellTheme(value) ?? selectedTheme,
        (next) => {
          const theme = next as WebShellTheme;
          handleSetValue(
            THEME_SETTING_KEY,
            webShellThemeToSettingValue(theme),
            scope === 'user' ? () => onThemeChange(theme) : undefined,
          );
        },
        WEB_SHELL_THEMES.map((theme) => ({
          value: theme,
          label: t(`theme.${theme}`),
        })),
        formatSettingLabel(setting, t),
        disabled,
      );
    }

    if (setting.key === LANGUAGE_SETTING_KEY) {
      return renderSelect(
        languageSettingToWebShellLanguage(value) ?? selectedLanguage,
        (next) => onLanguageChange(next as WebShellLanguage, scope),
        WEB_SHELL_LANGUAGES.map((language) => ({
          value: language,
          label: languageLabel(language),
        })),
        formatSettingLabel(setting, t),
        disabled,
      );
    }

    if (setting.key === OUTPUT_LANGUAGE_SETTING_KEY) {
      // Model output language is a user-level preference applied by the
      // language command (which rewrites output-language.md and refreshes
      // running sessions); an empty value means follow the user's input. The
      // combobox offers the supported names but still accepts any language.
      const effective = String(value ?? '').trim();
      return (
        <OutputLanguageCombobox
          name={setting.key}
          label={formatSettingLabel(setting, t)}
          value={effective.toLowerCase() === 'auto' ? '' : effective}
          options={setting.options ?? []}
          placeholder={t('settings.placeholder.general.outputLanguage')}
          disabled={disabled}
          onCommit={(next) => onOutputLanguageChange(String(next ?? '').trim())}
        />
      );
    }

    if (SUB_DIALOG_KEYS.has(setting.key)) {
      return (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          className="max-w-[260px] truncate"
          onClick={() => onSubDialog(setting.key, scope)}
        >
          {formatValue(setting, scope, t) || t('settings.action.select')}
        </Button>
      );
    }

    if (setting.type === 'boolean') {
      const checked = value === true;
      const unsetToggleValue =
        value === undefined ? setting.unsetToggleValue : undefined;
      return (
        <Switch
          checked={checked}
          disabled={disabled}
          onCheckedChange={(next) =>
            handleSetValue(setting.key, unsetToggleValue ?? next)
          }
          aria-label={formatSettingLabel(setting, t)}
          aria-describedby={unsetBadgeId}
        />
      );
    }

    if (setting.type === 'enum' && setting.options?.length) {
      const currentIndex = setting.options.findIndex(
        (option) => option.value === value,
      );
      return renderSelect(
        currentIndex >= 0 ? String(currentIndex) : '',
        (next) => {
          const option = setting.options?.[Number(next)];
          if (option) handleSetValue(setting.key, option.value);
        },
        setting.options.map((option, index) => ({
          value: String(index),
          label: formatSettingOption(setting, option.value, option.label, t),
        })),
        formatSettingLabel(setting, t),
        disabled,
      );
    }

    return (
      <SettingInput
        name={setting.key}
        label={formatSettingLabel(setting, t)}
        type={
          setting.type === 'integer'
            ? 'integer'
            : setting.type === 'number'
              ? 'number'
              : 'text'
        }
        value={value}
        minimum={setting.minimum}
        maximum={setting.maximum}
        disabled={disabled}
        invalid={Boolean(fieldErrors[setting.key])}
        className={
          setting.type === 'number' || setting.type === 'integer'
            ? undefined
            : 'w-[min(220px,50vw)] max-md:w-full'
        }
        onCommit={(next) => handleSetValue(setting.key, next)}
        onValidationError={(err) => setFieldError(setting.key, err)}
        onClearError={() => clearFieldError(setting.key)}
      />
    );
  };

  return (
    <div
      className={
        embedded
          ? 'flex min-h-0 flex-1 flex-col text-sm text-foreground'
          : 'flex max-w-[min(var(--chat-regular-content-width,1000px),calc(100vw-64px))] flex-col overflow-hidden rounded-xl border border-border bg-background text-sm text-foreground'
      }
      data-keyboard-scope
    >
      {!embedded && (
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-balance">
              {t('settings.title')}
            </h2>
            <div className="mt-0.5 text-xs text-muted-foreground">
              {t('settings.scope.workspace')}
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
        onValueChange={(next) => {
          const nextScope = next as Scope;
          // Mark the user-chosen scope as applied so echoing it back through
          // initialScope does not trigger the deep-link clamp on a deliberate
          // manual switch (e.g. inspecting Workspace settings in standalone).
          appliedInitialScopeRef.current = nextScope;
          setFieldErrors({});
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
        }}
      >
        {restartPending &&
          (activeGroup?.id === 'Connections' || showArchivedSessions) && (
            <div className="border-b border-border px-3 py-2 max-md:py-1.5">
              <Badge variant="secondary">{t('settings.requiresRestart')}</Badge>
            </div>
          )}
        {activeGroup?.id !== 'Connections' && !showArchivedSessions && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2 max-md:gap-x-2 max-md:gap-y-1.5 max-md:py-1.5">
            <TabsList className="shrink-0 p-0">
              <TabsTrigger
                value="workspace"
                className="max-md:px-2.5 max-md:text-xs"
              >
                {t('settings.scope.workspace')}
              </TabsTrigger>
              <TabsTrigger
                value="user"
                className="max-md:px-2.5 max-md:text-xs"
              >
                {t('settings.scope.user')}
              </TabsTrigger>
            </TabsList>
            {((scope === 'workspace' && workspaceControl) ||
              restartPending) && (
              <div className="flex min-w-0 flex-1 items-center justify-end gap-2 max-md:min-w-[120px]">
                {scope === 'workspace' ? workspaceControl : null}
                {restartPending && (
                  <Badge variant="secondary" className="shrink-0">
                    {t('settings.requiresRestart')}
                  </Badge>
                )}
              </div>
            )}
          </div>
        )}

        <TabsContent
          value={scope}
          forceMount
          className="grid min-h-0 flex-1 grid-cols-[190px_minmax(0,1fr)] outline-none max-md:grid-cols-1 max-md:grid-rows-[auto_minmax(0,1fr)]"
        >
          <div className="relative flex min-h-0 min-w-0 flex-col border-e border-border bg-muted/20 max-md:border-e-0 max-md:border-b">
            <nav
              ref={navRef}
              className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-3 max-md:flex-row max-md:items-center max-md:gap-1.5 max-md:overflow-x-auto max-md:overflow-y-hidden max-md:px-3 max-md:py-1.5 max-md:scroll-px-3"
              aria-label={t('settings.title')}
            >
              {categories.map((category) => (
                <Button
                  key={category.id}
                  ref={(node) => {
                    if (node) categoryButtonRefs.current.set(category.id, node);
                    else categoryButtonRefs.current.delete(category.id);
                  }}
                  type="button"
                  variant={
                    category.id === activeCategory ? 'secondary' : 'ghost'
                  }
                  size="sm"
                  aria-current={
                    category.id === activeCategory ? 'page' : undefined
                  }
                  className="w-full justify-start gap-2 px-2.5 max-md:min-h-11 max-md:w-auto max-md:shrink-0 max-md:px-3"
                  onClick={() => selectCategory(category.id)}
                >
                  <CategoryIcon category={category.id} />
                  <span className="min-w-0 flex-1 truncate text-start">
                    {category.label}
                  </span>
                  {category.id !== 'Archived' && (
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {Math.max(
                        1,
                        category.items.filter(
                          (item) => item.type !== 'model-management',
                        ).length,
                      )}
                    </span>
                  )}
                </Button>
              ))}
            </nav>
            {navOverflow.left && (
              <div
                aria-hidden="true"
                data-nav-scroll-cue="left"
                className="pointer-events-none absolute inset-y-0 left-0 z-10 hidden w-7 bg-gradient-to-r from-background to-transparent max-md:block"
              />
            )}
            {navOverflow.right && (
              <div
                aria-hidden="true"
                data-nav-scroll-cue="right"
                className="pointer-events-none absolute inset-y-0 right-0 z-10 hidden w-7 bg-gradient-to-l from-background to-transparent max-md:block"
              />
            )}
          </div>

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
            {activeGroup && (
              <div className="mx-auto w-full max-w-5xl">
                {modelPreferencesCwd && (
                  <WorkspaceModelPreferencesSection
                    workspaceCwd={modelPreferencesCwd}
                    scope={scope}
                  />
                )}
                {activeRows.length > 0 && (
                  <Card className={modelPreferencesCwd ? 'mt-4' : undefined}>
                    <CardHeader>
                      <CardTitle className="flex items-center gap-2">
                        <CategoryIcon category={activeGroup.id} />
                        {activeGroup.label}
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="-mb-(--card-spacing) p-0">
                      <FieldGroup className="gap-0">
                        {activeRows.map((item, index) => {
                          const separator = index > 0 && (
                            <Separator className="mx-5 w-auto max-md:mx-4" />
                          );
                          if (
                            item.type === 'local' &&
                            item.localKey === 'arrowKeyHistory' &&
                            arrowKeyHistory
                          ) {
                            const label = t('settings.arrowKeyHistory.label');
                            const disabled =
                              arrowKeyHistory.setEnabled === undefined;
                            return (
                              <div key={item.localKey}>
                                {separator}
                                <SettingsRow
                                  title={label}
                                  description={t(
                                    disabled
                                      ? 'settings.arrowKeyHistory.disabledByHost'
                                      : 'settings.arrowKeyHistory.description',
                                  )}
                                  control={
                                    <Switch
                                      aria-label={label}
                                      checked={arrowKeyHistory.enabled}
                                      disabled={disabled}
                                      onCheckedChange={
                                        arrowKeyHistory.setEnabled
                                      }
                                    />
                                  }
                                />
                              </div>
                            );
                          }
                          if (
                            item.type === 'local' &&
                            item.localKey === 'browserNotifications' &&
                            notifications
                          ) {
                            const unavailable =
                              notifications.permission === 'unavailable';
                            const status = unavailable
                              ? 'unavailable'
                              : notifications.pending
                                ? 'requesting'
                                : notifications.permission === 'denied'
                                  ? 'denied'
                                  : notifications.error
                                    ? 'error'
                                    : notifications.enabled
                                      ? notifications.permission === 'granted'
                                        ? 'enabled'
                                        : 'waiting'
                                      : 'disabled';
                            return (
                              <div key={item.localKey}>
                                {separator}
                                <SettingsRow
                                  title={t('browserNotifications.label')}
                                  description={[
                                    t('browserNotifications.description'),
                                    t(`browserNotifications.${status}`),
                                    ...(!notifications.persistent
                                      ? [t('browserNotifications.temporary')]
                                      : []),
                                  ].join(' ')}
                                  control={
                                    <div className="flex items-center gap-2">
                                      {notifications.enabled &&
                                        notifications.permission ===
                                          'default' && (
                                          <Button
                                            variant="outline"
                                            size="sm"
                                            disabled={notifications.pending}
                                            onClick={() =>
                                              void notifications.setEnabled(
                                                true,
                                              )
                                            }
                                          >
                                            {t('browserNotifications.allow')}
                                          </Button>
                                        )}
                                      <Switch
                                        aria-label={t(
                                          'browserNotifications.label',
                                        )}
                                        checked={notifications.enabled}
                                        disabled={
                                          notifications.pending ||
                                          (unavailable &&
                                            !notifications.enabled)
                                        }
                                        onCheckedChange={(enabled) =>
                                          void notifications.setEnabled(enabled)
                                        }
                                      />
                                    </div>
                                  }
                                />
                              </div>
                            );
                          }
                          if (item.type === 'local') {
                            return (
                              <div key={item.localKey}>
                                {separator}
                                <SettingsRow
                                  title={t('settings.label.ui.chatWidth')}
                                  description={t(
                                    'settings.description.ui.chatWidth',
                                  )}
                                  control={renderSelect(
                                    chatWidthMode,
                                    (next) =>
                                      onChatWidthModeChange(
                                        next as ChatWidthMode,
                                      ),
                                    [
                                      {
                                        value: '1000',
                                        label: t(
                                          'settings.option.ui.chatWidth.1000',
                                        ),
                                      },
                                      {
                                        value: 'wide',
                                        label: t(
                                          'settings.option.ui.chatWidth.wide',
                                        ),
                                      },
                                    ],
                                    t('settings.label.ui.chatWidth'),
                                    false,
                                  )}
                                />
                              </div>
                            );
                          }
                          if (item.type === 'live') {
                            return liveSetup ? (
                              <div key="live-voice-setup">
                                {separator}
                                <LiveVoiceSettingsCard setup={liveSetup} />
                              </div>
                            ) : null;
                          }
                          if (item.type === 'local-control') {
                            return (
                              <div key="local-control">
                                {separator}
                                <LocalControlSettingsCard />
                                {(hasConnectionsCategory ||
                                  onOpenDaemonStatus) && (
                                  <div
                                    data-testid="daemon-settings-links"
                                    className="flex flex-wrap items-center gap-2 px-5 py-3 max-md:px-4"
                                  >
                                    {hasConnectionsCategory && (
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        className="max-md:min-h-10"
                                        onClick={() => {
                                          selectCategory('Connections');
                                          // The pressed button unmounts with
                                          // the swapped item group; move focus
                                          // to the destination nav pill so
                                          // keyboard users do not drop to body.
                                          categoryButtonRefs.current
                                            .get('Connections')
                                            ?.focus();
                                        }}
                                      >
                                        <CableIcon
                                          data-icon="inline-start"
                                          aria-hidden="true"
                                        />
                                        {t(
                                          'settings.localControl.openConnections',
                                        )}
                                      </Button>
                                    )}
                                    {onOpenDaemonStatus && (
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        className="max-md:min-h-10"
                                        onClick={onOpenDaemonStatus}
                                      >
                                        <ActivityIcon
                                          data-icon="inline-start"
                                          aria-hidden="true"
                                        />
                                        {t(
                                          'settings.localControl.openDaemonStatus',
                                        )}
                                      </Button>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          }

                          if (
                            (item.setting.key === LANGUAGE_SETTING_KEY ||
                              item.setting.key === 'visionBridgeTimeoutMs') &&
                            scope === 'workspace' &&
                            !workspaceSettingsWritable
                          ) {
                            // Standalone sessions can edit these settings at
                            // user scope only.
                            return null;
                          }

                          if (
                            item.setting.key === OUTPUT_LANGUAGE_SETTING_KEY &&
                            scope === 'workspace'
                          ) {
                            // The language command persists this at user
                            // scope only; showing it under the workspace tab
                            // would imply a workspace override that the write
                            // path cannot honor.
                            return null;
                          }

                          const setting = item.setting;
                          const description = formatSettingDescription(
                            setting,
                            t,
                          );
                          const tightenHint =
                            scope === 'workspace' &&
                            isTightenOnlySetting(setting)
                              ? t('settings.tightenOnlyHint')
                              : undefined;
                          const hintKey = scopeHintKey(setting, scope);
                          const hasScopeValue = scopeHasValue(setting, scope);
                          const unsetBadgeId =
                            setting.type === 'boolean' &&
                            resolveValue(setting, scope) === undefined
                              ? `${settingsId}-unset-${setting.key}`
                              : undefined;
                          const scopeHint = hintKey
                            ? t(hintKey, {
                                scope: t(
                                  scope === 'workspace'
                                    ? 'settings.scope.user'
                                    : 'settings.scope.workspace',
                                ),
                              })
                            : undefined;
                          return (
                            <div key={setting.key}>
                              {separator}
                              <SettingsRow
                                title={formatSettingLabel(setting, t)}
                                description={
                                  [description, tightenHint, scopeHint]
                                    .filter(Boolean)
                                    .join(' · ') || undefined
                                }
                                error={fieldErrors[setting.key]}
                                metadata={
                                  hasScopeValue ? (
                                    <Badge variant="secondary">
                                      {scope === 'workspace'
                                        ? t('settings.scope.workspace')
                                        : t('settings.scope.user')}
                                    </Badge>
                                  ) : unsetBadgeId ? (
                                    <Badge id={unsetBadgeId} variant="outline">
                                      {t('settings.value.unset')}
                                    </Badge>
                                  ) : undefined
                                }
                                control={
                                  <>
                                    {busyKeys.has(setting.key) && <Spinner />}
                                    {renderSettingControl(
                                      setting,
                                      unsetBadgeId,
                                    )}
                                  </>
                                }
                              />
                            </div>
                          );
                        })}
                      </FieldGroup>
                    </CardContent>
                  </Card>
                )}
                {showModelManagement && modelManagementSectionProps && (
                  <div
                    className={
                      activeRows.length > 0 || modelPreferencesCwd
                        ? 'mt-4'
                        : undefined
                    }
                  >
                    {modelPreferencesCwd ? (
                      <details>
                        <summary className="mb-2 cursor-pointer text-sm font-medium">
                          {t('settings.modelPreferences.providerSettings')}
                        </summary>
                        <ModelManagementSection
                          {...modelManagementSectionProps}
                        />
                      </details>
                    ) : (
                      <ModelManagementSection
                        {...modelManagementSectionProps}
                      />
                    )}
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
