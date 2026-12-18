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
  ChevronDownIcon,
  DatabaseIcon,
  FileSearchIcon,
  FlaskConicalIcon,
  MonitorIcon,
  PaletteIcon,
  RotateCcwIcon,
  SearchIcon,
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
import { ReadAloudSettingsRow } from '../../read-aloud/ReadAloudSettingsRow';
import { LiveVoiceSettingsCard } from '../../live/LiveVoiceSettingsCard';
import type { UseLiveVoiceSetupResult } from '../../live/useLiveVoiceSetup';
import {
  WEB_SHELL_THEMES,
  WebShellThemeId,
  THEME_SETTING_KEY,
  LANGUAGE_SETTING_KEY,
  themeSettingToWebShellTheme,
  useTheme,
  useThemePresets,
  webShellThemeToSettingValue,
  type WebShellTheme,
} from '../../themeContext';
import { AppearanceSettings } from '../../themes/AppearanceSettings';
import { BrowserAppearanceContext } from '../../themes/useBrowserAppearance';
import {
  ModelManagementSection,
  useSettingsModelDefaults,
  type ModelManagementProps,
} from './ModelManagementSection';
import { UnsavedIndicatorDot } from './ModelPreferencesSection';
import {
  formatAuxModelValue,
  formatModelFallbacksValue,
  formatSubDialogTooltip,
  type ModelValueLookup,
} from '../../settings/model-setting-target';
import { LocalControlSettingsCard } from './LocalControlSettingsCard';
import {
  isTightenOnlySetting,
  isUserOnlySetting,
} from './settings-scope-policy';
import { OutputLanguageCombobox } from './OutputLanguageCombobox';
import { ApprovalModeCheckboxes } from './ApprovalModeCheckboxes';
import { Alert, AlertAction, AlertDescription } from '../ui/alert';
import { Badge } from '../ui/badge';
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
import { CareModeQuickToggle, CareModeSettingsRow } from '../../care-mode';

import {
  isItemVisible,
  isSettingVisible,
  OUTPUT_LANGUAGE_SETTING_KEY,
  SESSION_RECAP_SETTING_KEY,
  type WebShellSettingsOptions,
} from '../../settings';
import { FontSizeSettingsControl } from '../../typography/FontSizeSettingsControl';
import {
  collectPendingRestartLabels,
  countFilteredCategoryItems,
  formatDefaultSettingValue,
  isHttpUnsupportedStatus,
  isSettingHonoredInScope,
  isSettingVisibleInScope,
  isSettingWritableInScope,
  matchesLocalSettingQuery,
  matchesSectionCardQuery,
  matchesSettingQuery,
} from './settings-search';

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
  unsetValue?: (
    scope: 'workspace' | 'user',
    key: string,
  ) => Promise<DaemonSettingUpdateResult>;
  liveSetup?: UseLiveVoiceSetupResult;
  workspaceRecapWritable?: boolean;
}

const AUX_MODEL_SETTING_KEYS = new Set([
  'advisorModel',
  'compactionModel',
  'imageModel',
  'fastModel',
  'visionModel',
  'voiceModel',
]);

const SESSION_DEFAULT_MODEL_KEYS = new Set([
  'serve.newSessionModel',
  'serve.subSessionModel',
]);
const SUB_DIALOG_KEYS = new Set([...AUX_MODEL_SETTING_KEYS, 'modelFallbacks']);
const HIDDEN_SETTING_KEYS = new Set([
  'ui.enableUserFeedback',
  // Compact behavior is fixed on in the web shell; the daemon schema still
  // carries the retired setting, so keep it hidden from the panel.
  'ui.compactMode',
  'mcpServers',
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
  appearance = false,
): string {
  if (appearance && setting.key === THEME_SETTING_KEY)
    return t('appearance.shared');
  return translateSettingText(
    t,
    `settings.label.${setting.key}`,
    setting.label,
  );
}

function formatSettingDescription(
  setting: DaemonSettingDescriptor,
  t: Translator,
  appearance = false,
): string | undefined {
  if (appearance && setting.key === THEME_SETTING_KEY)
    return t('appearance.sharedHint');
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
  if (setting.key === 'model.reasoningEffort' && value === 'none') {
    return t('reasoning.effort.none');
  }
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
  lookup?: ModelValueLookup,
): string {
  const effective = resolveValue(setting, scope);
  if (effective === undefined || effective === null) return '';
  if (setting.key === 'compactionModel' && effective === '')
    return t('model.useMain');
  if (
    (setting.key === 'advisorModel' || setting.key === 'imageModel') &&
    effective === ''
  )
    return t('model.disabled');
  if (effective === '') return '';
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
      : setting.key === 'model.reasoningEffort' && effective === 'none'
        ? t('reasoning.effort.none')
        : String(effective);
  }
  if (setting.key === 'modelFallbacks') {
    return formatModelFallbacksValue(effective, lookup);
  }
  if (AUX_MODEL_SETTING_KEYS.has(setting.key)) {
    return formatAuxModelValue(String(effective), lookup);
  }
  return String(effective).replaceAll('\0', ' · ');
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

function scopeHintKey(
  setting: DaemonSettingDescriptor,
  scope: Scope,
): 'settings.modifiedIn' | 'settings.alsoModifiedIn' | undefined {
  if (isUserOnlySetting(setting)) return undefined;
  const otherScope: Scope = scope === 'workspace' ? 'user' : 'workspace';
  const otherHasValue =
    isSettingHonoredInScope(setting, otherScope) &&
    scopeHasValue(setting, otherScope);
  if (!otherHasValue) return undefined;
  return isSettingHonoredInScope(setting, scope) &&
    scopeHasValue(setting, scope)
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
  appearance: 'builtin:appearance',
  careMode: 'builtin:care-mode',
  chatWidth: 'builtin:chat-width',
  fontSize: 'builtin:font-size',
  arrowKeyHistory: 'builtin:arrow-key-history',
  browserNotifications: 'builtin:browser-notifications',
  readAloud: 'builtin:read-aloud',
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
          <span>{title}</span>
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
  onClearValidationError,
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
  onClearValidationError: () => void;
  placeholder?: string;
  className?: string;
}) {
  const { t } = useI18n();
  const currentValue = String(value ?? '');
  const [draft, setDraft] = useState(currentValue);
  const skipBlurCommitRef = useRef(false);
  const prevValueRef = useRef(currentValue);
  const clearValidationErrorRef = useRef(onClearValidationError);
  clearValidationErrorRef.current = onClearValidationError;

  useEffect(() => {
    setDraft(currentValue);
    if (prevValueRef.current !== currentValue) {
      prevValueRef.current = currentValue;
      clearValidationErrorRef.current();
    }
  }, [currentValue]);

  // A draft-local validation error belongs to this mounted input's edit, so
  // unmounting the row (category/scope switch or filter change) clears it
  // instead of annotating a fresh valid value on remount.
  useEffect(() => () => clearValidationErrorRef.current(), []);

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
    const nextValue =
      name === 'ui.brand.name' && draft.length > 0 && !draft.trim()
        ? ''
        : draft;
    if (nextValue === currentValue) {
      if (draft !== currentValue) setDraft(currentValue);
      return;
    }
    // Keep in sync with MAX_BRAND_NAME_LENGTH and EDITABLE_LOGO in
    // packages/cli/src/services/web-shell-brand.ts; the daemon re-validates.
    if (name === 'ui.brand.name' && nextValue.length > 80) {
      onValidationError(t('settings.invalidBrandName'));
      return;
    }
    if (
      name === 'ui.brand.logoPath' &&
      nextValue &&
      !/^brand\/[A-Za-z0-9][A-Za-z0-9_-]*\.svg$/.test(nextValue)
    ) {
      onValidationError(t('settings.invalidBrandLogoPath'));
      return;
    }
    if (nextValue !== draft) setDraft(nextValue);
    applyCommitResult(onCommit(nextValue), () => setDraft(currentValue));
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

const AUTO_COMPACT_THRESHOLD_KEY = 'context.autoCompactThreshold';

function formatThresholdPercent(fraction: number) {
  return String(Number((fraction * 100).toFixed(2)));
}

function PercentThresholdInput({
  name,
  label,
  value,
  defaultValue,
  minimum = 0.01,
  maximum = 1,
  disabled,
  onCommit,
  invalid,
  onInvalid,
  onClearError,
  onClearValidationError,
}: {
  name: string;
  label: string;
  value: unknown;
  defaultValue: number;
  minimum?: number;
  maximum?: number;
  disabled: boolean;
  onCommit: (value: number) => unknown;
  invalid: boolean;
  onInvalid: (message: string) => void;
  onClearError: () => void;
  onClearValidationError: () => void;
}) {
  const { t } = useI18n();
  const invalidStoredValue =
    typeof value === 'number' && !(value > 0 && value <= 1);
  const fraction =
    typeof value === 'number' && !invalidStoredValue ? value : defaultValue;
  const currentPercent = formatThresholdPercent(fraction);
  const [draft, setDraft] = useState(currentPercent);

  const edited = useRef(false);
  const clearValidationErrorRef = useRef(onClearValidationError);
  clearValidationErrorRef.current = onClearValidationError;
  useEffect(() => () => clearValidationErrorRef.current(), [value]);

  useEffect(() => {
    edited.current = false;
    setDraft(currentPercent);
  }, [value, currentPercent]);

  const commit = () => {
    // Older settings may have more precision or be below the editor minimum.
    if (!edited.current) {
      onClearValidationError();
      return;
    }
    edited.current = false;
    if (!invalidStoredValue && draft === currentPercent) return;
    const trimmed = draft.trim().replace(/%\s*$/, '');
    const parsed = Number(trimmed) / 100;
    if (
      !trimmed ||
      !Number.isFinite(parsed) ||
      parsed < minimum ||
      parsed > maximum
    ) {
      setDraft(currentPercent);
      onInvalid(
        t('settings.autoCompactThreshold.invalid', {
          min: formatThresholdPercent(minimum),
          max: formatThresholdPercent(maximum),
        }),
      );
      return;
    }
    const next = Number(parsed.toFixed(4));
    if (invalidStoredValue || next !== fraction) {
      applyCommitResult(onCommit(next), () => setDraft(currentPercent));
    } else {
      setDraft(currentPercent);
    }
  };

  return (
    <div className="flex items-center gap-2">
      <Input
        type="text"
        inputMode="decimal"
        name={name}
        autoComplete="off"
        aria-label={`${label} (%)`}
        aria-invalid={invalid || undefined}
        value={draft}
        disabled={disabled}
        placeholder={formatThresholdPercent(defaultValue)}
        className="w-[min(80px,50vw)] max-md:w-full"
        onInput={() => {
          edited.current = true;
          onClearError();
        }}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur();
          if (event.key === 'Escape') {
            onClearError();
            edited.current = false;
            setDraft(currentPercent);
          }
        }}
      />
      <span aria-hidden="true" className="text-muted-foreground">
        %
      </span>
      {invalidStoredValue && (
        <span className="text-xs text-muted-foreground" role="status">
          {t('settings.invalidNumber')}{' '}
          {t('settings.defaultValue', { value: currentPercent + '%' })}
        </span>
      )}
    </div>
  );
}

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
  const [searchQuery, setSearchQuery] = useState('');
  const [modifiedOnly, setModifiedOnly] = useState(false);
  const [unsetUnsupported, setUnsetUnsupported] = useState(false);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const inFlightKeysRef = useRef<Set<string>>(new Set());
  const appliedInitialCategoryRef = useRef<string | undefined>(undefined);
  const navRef = useRef<HTMLElement | null>(null);
  const categoryButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [navOverflow, setNavOverflow] = useState({ left: false, right: false });
  const [fieldErrors, setFieldErrors] = useState<
    Readonly<Record<string, { message: string; local?: boolean }>>
  >({});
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
  const hasModelManagement = Boolean(modelManagementSectionProps);
  const hasConnections = Boolean(connections);
  const hasArchivedSessions = Boolean(archivedSessions);
  const hasWorkspaceDirectories = Boolean(workspaceDirectoriesSection);
  const hasDesktopConversations = Boolean(desktopConversationsSection);
  const buildCategories = useCallback(
    (forScope: Scope): SettingsPageCategory[] => {
      const groupableSettings = settings.filter(
        (setting) =>
          !HIDDEN_SETTING_KEYS.has(setting.key) &&
          !LIVE_SETTING_KEYS.has(setting.key),
      );
      const groups: SettingsPageCategory[] = groupByCategory(
        groupableSettings,
      ).map((group) => ({
        id: group.category,
        label: formatSettingCategory(group.category, t),
        items: group.items.map((setting) => ({
          type: 'setting' as const,
          setting,
        })),
      }));
      const localItems: LocalSettingItem[] = [
        { type: 'local', localKey: 'careMode' },
        { type: 'local', localKey: 'chatWidth' },
        { type: 'local', localKey: 'fontSize' },
      ];
      if (hasAppearance)
        localItems.unshift({ type: 'local', localKey: 'appearance' });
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
      (uiGroup?.items ?? localItems).push({
        type: 'local',
        localKey: 'readAloud',
      });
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
      if (hasModelManagement && !showInitialLoading) {
        const model = groups.find((group) => group.id === 'Model');
        if (model) model.items.push({ type: 'model-management' });
        else
          groups.push({
            id: 'Model',
            label: formatSettingCategory('Model', t),
            items: [{ type: 'model-management' }],
          });
      }
      if (hasConnections) {
        groups.push({
          id: 'Connections',
          label: formatSettingCategory('Connections', t),
          items: [{ type: 'connections' }],
        });
      }
      if (hasArchivedSessions) {
        groups.push({
          id: 'Archived',
          label: formatSettingCategory('Archived', t),
          items: [{ type: 'archived-sessions' }],
        });
      }
      // Extra directories are a workspace-scope concept; the User tab has no
      // equivalent list to show.
      if (hasWorkspaceDirectories && forScope === 'workspace') {
        groups.push({
          id: 'Workspace',
          label: t('workspaceDirectories.title'),
          items: [{ type: 'workspace-directories' }],
        });
      }
      // The desktop Conversations root is a shell-level choice, not a daemon
      // workspace/user setting, so it shows under both scope tabs.
      if (hasDesktopConversations) {
        groups.push({
          id: 'Desktop',
          label: formatSettingCategory('Desktop', t),
          items: [{ type: 'desktop-conversations' }],
        });
      }
      return (
        groups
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
          .filter((group) => group.items.length > 0)
          // Scope filtering runs after the category drop so a category whose rows
          // are all hidden in this scope still renders with a 0 badge instead of
          // disappearing from the nav. Badges, separators and the modified count
          // all read these items, so the filter has to happen here, not at render.
          .map((group) => ({
            ...group,
            items: group.items.filter(
              (item) =>
                item.type !== 'setting' ||
                isSettingVisibleInScope(
                  item.setting,
                  forScope,
                  workspaceSettingsWritable ?? false,
                ),
            ),
          }))
      );
    },
    [
      liveSetup,
      settings,
      t,
      hasAppearance,
      hasArrowKeyHistory,
      hasNotifications,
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
  });

  const categoryIdsKey = categories.map((category) => category.id).join('\0');
  const hasConnectionsCategory = categories.some(
    (category) => category.id === 'Connections',
  );

  const performSelectCategory = useCallback(
    (categoryId: string) => {
      // A manual click consumes any pending initialCategory so async loads
      // cannot snap the selection back to the initial deep link.
      appliedInitialCategoryRef.current = initialCategory;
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

  const { guardNavigation } = modelDefaults.leaveGuard;
  const selectCategory = useCallback(
    (categoryId: string) =>
      categoryId === 'Model'
        ? performSelectCategory(categoryId)
        : guardNavigation(() => performSelectCategory(categoryId)),
    [guardNavigation, performSelectCategory],
  );

  useEffect(() => {
    if (!initialCategory) {
      appliedInitialCategoryRef.current = undefined;
    }
    if (categories.length === 0) return;
    if (showInitialLoading && activeCategory) return;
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
  }, [activeCategory, categories, initialCategory, showInitialLoading]);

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
      unsetValue(scope, key)
        .then(async (result) => {
          let refreshed: DaemonWorkspaceSettingsStatus | undefined;
          try {
            refreshed = await reload();
          } catch {
            // reload failure is non-fatal — the override was already removed
          }
          if (
            !localAppearance &&
            key === THEME_SETTING_KEY &&
            scope === 'user'
          ) {
            const effective = refreshed?.settings.find(
              (setting) => setting.key === THEME_SETTING_KEY,
            )?.values.effective;
            const nextTheme = themeSettingToWebShellTheme(effective);
            if (nextTheme) onThemeChange(nextTheme);
          }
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
      clearFieldError,
      finishKeyWork,
      localAppearance,
      onThemeChange,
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

  const modifiedCount = useMemo(() => {
    let count = 0;
    for (const category of categories) {
      for (const item of category.items) {
        if (
          item.type === 'setting' &&
          isSettingVisibleInScope(
            item.setting,
            scope,
            workspaceSettingsWritable,
          ) &&
          isSettingHonoredInScope(item.setting, scope) &&
          scopeHasValue(item.setting, scope)
        ) {
          count += 1;
        }
      }
    }
    return count + modelDefaults.controller.modifiedKeys.size;
  }, [
    categories,
    modelDefaults.controller.modifiedKeys.size,
    scope,
    workspaceSettingsWritable,
  ]);

  const filteredCategories = useMemo(() => {
    if (!isFiltering) return [];
    const matched: Array<{
      id: string;
      label: string;
      items: SettingsPageItem[];
    }> = [];
    for (const category of categories) {
      const items: SettingsPageItem[] = [];
      for (const item of category.items) {
        if (item.type === 'setting') {
          if (
            !isSettingVisibleInScope(
              item.setting,
              scope,
              workspaceSettingsWritable,
            )
          ) {
            continue;
          }
          if (
            modifiedOnly &&
            (!isSettingHonoredInScope(item.setting, scope) ||
              !scopeHasValue(item.setting, scope))
          ) {
            continue;
          }
          if (
            normalizedQuery &&
            !matchesSettingQuery(
              item.setting,
              normalizedQuery,
              t,
              (setting, t) => formatSettingLabel(setting, t, hasAppearance),
              (setting, t) =>
                formatSettingDescription(setting, t, hasAppearance),
              formatSettingOption,
            )
          ) {
            continue;
          }
          items.push(item);
        } else if (
          item.type === 'local' &&
          !modifiedOnly &&
          normalizedQuery &&
          matchesLocalSettingQuery(item.localKey, normalizedQuery, t)
        ) {
          items.push(item);
        } else if (
          ((item.type === 'live' && liveSetup) ||
            item.type === 'local-control') &&
          !modifiedOnly &&
          normalizedQuery &&
          matchesSectionCardQuery(item.type, normalizedQuery, t)
        ) {
          items.push(item);
        } else if (
          item.type === 'model-management' &&
          modelDefaults.filterMatch !== null
        ) {
          items.push(item);
        }
      }
      if (items.length > 0) {
        matched.push({ id: category.id, label: category.label, items });
      }
    }
    return matched;
  }, [
    categories,
    hasAppearance,
    isFiltering,
    liveSetup,
    modelDefaults.filterMatch,
    modifiedOnly,
    normalizedQuery,
    scope,
    t,
    workspaceSettingsWritable,
  ]);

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
  const sessionDefaultRows = showModelManagement
    ? activeRows.filter(
        (item) =>
          item.type === 'setting' &&
          SESSION_DEFAULT_MODEL_KEYS.has(item.setting.key),
      )
    : [];
  const auxiliaryRows = showModelManagement
    ? activeRows.filter(
        (item) =>
          item.type === 'setting' &&
          SUB_DIALOG_KEYS.has(item.setting.key) &&
          item.setting.key !== 'modelFallbacks',
      )
    : [];
  const splitModelSections =
    sessionDefaultRows.length > 0 || auxiliaryRows.length > 0;
  const advancedRows = splitModelSections
    ? activeRows.filter(
        (item) =>
          !sessionDefaultRows.includes(item) && !auxiliaryRows.includes(item),
      )
    : [];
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
    placeholder?: string,
  ) => (
    <Select value={value} disabled={disabled} onValueChange={onChange}>
      <SelectTrigger
        size="sm"
        aria-label={ariaLabel}
        className="w-[min(160px,50vw)] bg-background max-md:w-full"
      >
        <SelectValue placeholder={placeholder} />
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
    const isBusy = busyKeys.has(`${scope}:${setting.key}`);
    // User-scope settings are editable (this PR enables user-scope writes); the
    // daemon rejects disallowed keys regardless of scope.
    const disabled =
      isBusy ||
      (scope === 'workspace' &&
        setting.key === SESSION_RECAP_SETTING_KEY &&
        settingsState.workspaceRecapWritable === false);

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
            !localAppearance && scope === 'user'
              ? () => onThemeChange(theme)
              : undefined,
          );
        },
        WEB_SHELL_THEMES.map((theme) => ({
          value: theme,
          label: hasAppearance ? t('appearance.' + theme) : t(`theme.${theme}`),
        })),
        formatSettingLabel(setting, t, hasAppearance),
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

    if (setting.key === 'ui.allowedApprovalModes') {
      return (
        <ApprovalModeCheckboxes
          label={formatSettingLabel(setting, t)}
          value={value}
          disabled={disabled || !isSettingWritableInScope(setting, scope)}
          onChange={(next) => handleSetValue(setting.key, next)}
        />
      );
    }

    if (SUB_DIALOG_KEYS.has(setting.key)) {
      const displayValue = formatValue(
        setting,
        scope,
        t,
        modelManagementSectionProps,
      );
      const title = formatSubDialogTooltip(
        setting.key,
        resolveValue(setting, scope),
      );
      return (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          title={title}
          className="max-w-[260px] min-w-0"
          onClick={() => onSubDialog(setting.key, scope)}
        >
          <span className="truncate">
            {displayValue || t('settings.action.select')}
          </span>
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

    if (
      setting.key === 'ui.followupSuggestionCount' &&
      setting.type === 'number' &&
      typeof value === 'number' &&
      [1, 2, 3].includes(value)
    ) {
      return renderSelect(
        String(value),
        (next) => handleSetValue(setting.key, Number(next)),
        ['1', '2', '3'].map((count) => ({ value: count, label: count })),
        formatSettingLabel(setting, t),
        disabled,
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
        setting.key === 'model.reasoningEffort'
          ? value === 'none'
            ? t('reasoning.effort.none')
            : String(value ?? t('settings.value.unset'))
          : undefined,
      );
    }

    const scopedKey = `${scope}:${setting.key}`;
    if (
      setting.key === AUTO_COMPACT_THRESHOLD_KEY &&
      typeof setting.default === 'number'
    ) {
      return (
        <PercentThresholdInput
          name={setting.key}
          label={formatSettingLabel(setting, t)}
          value={value}
          defaultValue={setting.default}
          minimum={setting.minimum}
          maximum={setting.maximum}
          disabled={disabled}
          onCommit={(next) => handleSetValue(setting.key, next)}
          invalid={Boolean(fieldErrors[scopedKey])}
          onInvalid={(message) => setFieldError(setting.key, message, true)}
          onClearError={() => clearFieldError(setting.key)}
          onClearValidationError={() => clearLocalFieldError(scopedKey)}
        />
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
        invalid={Boolean(fieldErrors[scopedKey])}
        className={
          setting.type === 'number' || setting.type === 'integer'
            ? undefined
            : 'w-[min(220px,50vw)] max-md:w-full'
        }
        onCommit={(next) => handleSetValue(setting.key, next)}
        onValidationError={(err) => setFieldError(setting.key, err, true)}
        onClearError={() => clearFieldError(setting.key)}
        onClearValidationError={() => clearLocalFieldError(scopedKey)}
      />
    );
  };

  const showScopeTabs =
    activeGroup?.id !== 'Connections' && !showArchivedSessions;
  const showFilterToolbar =
    Boolean(activeGroup) && showScopeTabs && !showInitialLoading;

  const restartNotice = restartPending ? (
    <div
      className="flex flex-wrap items-center gap-1.5"
      data-restart-pending-items={pendingRestartLabels.join(', ')}
    >
      <Badge variant="secondary">{t('settings.requiresRestart')}</Badge>
      {pendingRestartLabels.length > 0 && (
        <span className="text-xs text-muted-foreground">
          {t('settings.requiresRestartItems', {
            items: pendingRestartLabels.join(
              selectedLanguage.startsWith('zh') ? '、' : ', ',
            ),
          })}
        </span>
      )}
    </div>
  ) : null;

  const renderPageRowItem = (item: SettingsPageItem, index: number) => {
    const separator = index > 0 && (
      <Separator className="mx-5 w-auto max-md:mx-4" />
    );
    if (item.type === 'local' && item.localKey === 'appearance') {
      return (
        <div key={item.localKey}>
          {separator}
          <AppearanceSettings />
        </div>
      );
    }
    if (item.type === 'local' && item.localKey === 'careMode') {
      return (
        <div key={item.localKey}>
          {separator}
          <CareModeSettingsRow />
        </div>
      );
    }
    if (
      item.type === 'local' &&
      item.localKey === 'arrowKeyHistory' &&
      arrowKeyHistory
    ) {
      const label = t('settings.arrowKeyHistory.label');
      const disabled = arrowKeyHistory.setEnabled === undefined;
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
            metadata={
              <Badge variant="outline">{t('settings.scope.browser')}</Badge>
            }
            control={
              <Switch
                aria-label={label}
                checked={arrowKeyHistory.enabled}
                disabled={disabled}
                onCheckedChange={arrowKeyHistory.setEnabled}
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
      const unavailable = notifications.permission === 'unavailable';
      const statusText = unavailable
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
              t(`browserNotifications.${statusText}`),
              ...(!notifications.persistent
                ? [t('browserNotifications.temporary')]
                : []),
            ].join(' ')}
            metadata={
              <Badge variant="outline">{t('settings.scope.browser')}</Badge>
            }
            control={
              <div className="flex items-center gap-2">
                {notifications.enabled &&
                  notifications.permission === 'default' && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={notifications.pending}
                      onClick={() => void notifications.setEnabled(true)}
                    >
                      {t('browserNotifications.allow')}
                    </Button>
                  )}
                <Switch
                  aria-label={t('browserNotifications.label')}
                  checked={notifications.enabled}
                  disabled={
                    notifications.pending ||
                    (unavailable && !notifications.enabled)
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
    if (item.type === 'local' && item.localKey === 'fontSize') {
      return (
        <div key={item.localKey}>
          {separator}
          <FontSizeSettingsControl />
        </div>
      );
    }
    if (item.type === 'local' && item.localKey === 'readAloud') {
      return (
        <div key={item.localKey}>
          {separator}
          <ReadAloudSettingsRow />
        </div>
      );
    }
    if (item.type === 'local') {
      return (
        <div key={item.localKey}>
          {separator}
          <SettingsRow
            title={t('settings.label.ui.chatWidth')}
            description={t('settings.description.ui.chatWidth')}
            metadata={
              <Badge variant="outline">{t('settings.scope.browser')}</Badge>
            }
            control={renderSelect(
              chatWidthMode,
              (next) => onChatWidthModeChange(next as ChatWidthMode),
              [
                {
                  value: '1000',
                  label: t('settings.option.ui.chatWidth.1000'),
                },
                {
                  value: 'wide',
                  label: t('settings.option.ui.chatWidth.wide'),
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
          {(hasConnectionsCategory || onOpenDaemonStatus) && (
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
                    guardNavigation(() => {
                      performSelectCategory('Connections');
                      // The pressed button unmounts with the swapped item
                      // group; move focus to the destination nav pill so
                      // keyboard users do not drop to body.
                      categoryButtonRefs.current.get('Connections')?.focus();
                    });
                  }}
                >
                  <CableIcon data-icon="inline-start" aria-hidden="true" />
                  {t('settings.localControl.openConnections')}
                </Button>
              )}
              {onOpenDaemonStatus && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="max-md:min-h-10"
                  onClick={() => guardNavigation(onOpenDaemonStatus)}
                >
                  <ActivityIcon data-icon="inline-start" aria-hidden="true" />
                  {t('settings.localControl.openDaemonStatus')}
                </Button>
              )}
            </div>
          )}
        </div>
      );
    }
    if (item.type !== 'setting') return null;
    if (
      !isSettingVisibleInScope(item.setting, scope, workspaceSettingsWritable)
    ) {
      return null;
    }

    const setting = item.setting;
    const label = formatSettingLabel(setting, t, hasAppearance);
    const description = formatSettingDescription(setting, t, hasAppearance);
    const tightenHint =
      scope === 'workspace' && isTightenOnlySetting(setting)
        ? t('settings.tightenOnlyHint')
        : undefined;
    const hintKey = scopeHintKey(setting, scope);
    const hasScopeValue =
      isSettingHonoredInScope(setting, scope) && scopeHasValue(setting, scope);
    const otherScope: Scope = scope === 'workspace' ? 'user' : 'workspace';
    const otherScopeHasValue =
      setting.key !== 'general.displayLanguage' &&
      isSettingHonoredInScope(setting, otherScope) &&
      scopeHasValue(setting, otherScope);
    const defaultValueText =
      setting.key === AUTO_COMPACT_THRESHOLD_KEY &&
      typeof setting.default === 'number'
        ? formatThresholdPercent(setting.default) + '%'
        : formatDefaultSettingValue(setting, t, formatSettingOption);
    const unsetBadgeId =
      setting.type === 'boolean' && resolveValue(setting, scope) === undefined
        ? `${settingsId}-unset-${setting.key}`
        : undefined;
    const scopeHint = hintKey
      ? t(hintKey, {
          scope: t(
            otherScope === 'workspace'
              ? 'settings.scope.workspace'
              : 'settings.scope.user',
          ),
        })
      : undefined;
    const defaultHint =
      hasScopeValue && defaultValueText !== undefined
        ? t('settings.defaultValue', { value: defaultValueText })
        : undefined;
    const showRestartHint =
      setting.requiresRestart &&
      setting.key !== LANGUAGE_SETTING_KEY &&
      setting.key !== OUTPUT_LANGUAGE_SETTING_KEY;
    const canReset =
      Boolean(unsetValue) &&
      !unsetUnsupported &&
      hasScopeValue &&
      isSettingWritableInScope(setting, scope);
    const isBusy = busyKeys.has(`${scope}:${setting.key}`);

    // Keep the primary scope/unset badge first so aria-describedby lookups
    // targeting the unset badge remain deterministic.
    const primaryBadge = hasScopeValue ? (
      <Badge variant="secondary">
        {scope === 'workspace'
          ? t('settings.scope.workspace')
          : t('settings.scope.user')}
      </Badge>
    ) : otherScopeHasValue ? (
      <Badge variant="outline">
        {t(
          scope === 'workspace'
            ? 'settings.source.inherited'
            : 'settings.source.overriddenIn',
          {
            scope: t(
              otherScope === 'workspace'
                ? 'settings.scope.workspace'
                : 'settings.scope.user',
            ),
          },
        )}
      </Badge>
    ) : unsetBadgeId ? (
      <Badge id={unsetBadgeId} variant="outline">
        {t('settings.value.unset')}
      </Badge>
    ) : defaultValueText !== undefined ? (
      <Badge variant="outline">{t('settings.source.default')}</Badge>
    ) : null;

    const restartHintBadge = showRestartHint ? (
      <Badge
        variant="outline"
        className="text-[11px] font-normal text-muted-foreground"
      >
        {t('settings.requiresRestartHint')}
      </Badge>
    ) : null;

    return (
      // Scope-keyed so a scope switch remounts the row: a rollback restores the
      // snapshot of the scope that started the write, and reusing the input
      // across scopes would copy that value into the other scope's field.
      // Saving alone must not remount it — that would drop the draft.
      <div key={`${scope}:${setting.key}`}>
        {separator}
        <SettingsRow
          title={label}
          description={
            [description, tightenHint, scopeHint, defaultHint]
              .filter(Boolean)
              .join(' · ') || undefined
          }
          error={fieldErrors[`${scope}:${setting.key}`]?.message}
          metadata={
            primaryBadge || restartHintBadge ? (
              <>
                {primaryBadge}
                {restartHintBadge}
              </>
            ) : undefined
          }
          control={
            // Keep the control mounted while saving: unmounting it would drop
            // the draft and defeat the rollback on a rejected write.
            <div className="flex flex-wrap items-center justify-end gap-2 max-md:justify-start">
              {isBusy && <Spinner />}
              {renderSettingControl(setting, unsetBadgeId)}
              {canReset && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isBusy}
                  data-reset-setting={setting.key}
                  aria-label={t('settings.reset.ariaLabel', { label })}
                  className="gap-1 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => handleUnsetValue(setting.key)}
                >
                  <RotateCcwIcon className="size-3.5" aria-hidden="true" />
                  {t('settings.action.reset')}
                </Button>
              )}
            </div>
          }
        />
      </div>
    );
  };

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

  const hasVisibleCategoryContent =
    activeRows.length > 0 ||
    Boolean(showModelManagement && modelManagementSectionProps) ||
    Boolean(showConnections && connections) ||
    Boolean(showArchivedSessions) ||
    Boolean(showWorkspaceDirectories && workspaceDirectoriesSection) ||
    Boolean(showDesktopConversations && desktopConversationsSection);

  return (
    <div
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
        {restartPending && !showScopeTabs && (
          <div className="border-b border-border px-3 py-2 max-md:py-1.5">
            {restartNotice}
          </div>
        )}
        {showScopeTabs && (
          <div className="flex flex-col gap-2 border-b border-border px-3 py-2 max-md:gap-y-1.5 max-md:py-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2 max-md:gap-x-2 max-md:gap-y-1.5">
              <div className="flex flex-wrap items-center gap-3 max-md:contents">
                <TabsList className="shrink-0 p-0">
                  <TabsTrigger
                    value="workspace"
                    className="max-md:px-2.5 max-md:text-xs"
                  >
                    {t('settings.scope.workspace')}
                    {modelDefaults.controller.dirtyCounts.workspace > 0 && (
                      <UnsavedIndicatorDot indicator="scope-workspace" />
                    )}
                  </TabsTrigger>
                  <TabsTrigger
                    value="user"
                    className="max-md:px-2.5 max-md:text-xs"
                  >
                    {t('settings.scope.user')}
                    {modelDefaults.controller.dirtyCounts.user > 0 && (
                      <UnsavedIndicatorDot indicator="scope-user" />
                    )}
                  </TabsTrigger>
                </TabsList>
                <span className="text-xs text-muted-foreground max-md:order-last max-md:basis-full">
                  {t(
                    scope === 'workspace'
                      ? 'settings.scope.workspaceFileHint'
                      : 'settings.scope.userFileHint',
                  )}
                </span>
              </div>
              {((scope === 'workspace' &&
                modelDefaults.guardedWorkspaceControl) ||
                restartPending) && (
                <div className="flex min-w-0 flex-1 items-center justify-end gap-2 max-md:min-w-[120px]">
                  {scope === 'workspace'
                    ? modelDefaults.guardedWorkspaceControl
                    : null}
                  {restartNotice}
                </div>
              )}
            </div>
            {showFilterToolbar && (
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[200px] max-w-sm flex-1">
                  <SearchIcon
                    className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <Input
                    type="text"
                    role="searchbox"
                    value={searchQuery}
                    placeholder={t('settings.search.placeholder')}
                    aria-label={t('settings.search.ariaLabel')}
                    className="h-8 ps-8 pe-8 text-sm"
                    onChange={(event) => setSearchQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape' && searchQuery) {
                        event.preventDefault();
                        event.stopPropagation();
                        event.nativeEvent.stopPropagation();
                        setSearchQuery('');
                      }
                    }}
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      aria-label={t('settings.search.clear')}
                      className="absolute end-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground"
                      onClick={() => setSearchQuery('')}
                    >
                      <XIcon className="size-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
                <Button
                  type="button"
                  variant={modifiedOnly ? 'secondary' : 'outline'}
                  size="sm"
                  aria-pressed={modifiedOnly}
                  data-filter-modified-only=""
                  className="h-8 gap-1.5"
                  onClick={() => setModifiedOnly((current) => !current)}
                >
                  <span>{t('settings.filter.modifiedOnly')}</span>
                  <span className="rounded bg-muted px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
                    {modifiedCount}
                  </span>
                </Button>
                {isItemVisible('builtin:care-mode', presentation) && (
                  <CareModeQuickToggle />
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
                    !isFiltering && category.id === activeCategory
                      ? 'secondary'
                      : 'ghost'
                  }
                  size="sm"
                  aria-current={
                    !isFiltering && category.id === activeCategory
                      ? 'page'
                      : undefined
                  }
                  className="w-full justify-start gap-2 px-2.5 max-md:min-h-11 max-md:w-auto max-md:shrink-0 max-md:px-3"
                  onClick={() => selectCategory(category.id)}
                >
                  <CategoryIcon category={category.id} />
                  <span className="min-w-0 flex-1 truncate text-start">
                    {category.label}
                  </span>
                  {category.id === 'Model' &&
                    modelDefaults.controller.totalDirty > 0 && (
                      <UnsavedIndicatorDot indicator="model-category" />
                    )}
                  {category.id !== 'Archived' && (
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {(() => {
                        const visibleCount = category.items.filter(
                          (item) =>
                            item.type !== 'model-management' &&
                            (item.type !== 'setting' ||
                              isSettingVisibleInScope(
                                item.setting,
                                scope,
                                workspaceSettingsWritable,
                              )),
                        ).length;
                        return visibleCount === 0 &&
                          category.items.some(
                            (item) => item.type === 'model-management',
                          )
                          ? 1
                          : visibleCount;
                      })()}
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
            {activeGroup && isFiltering && showFilterToolbar && (
              <div className="mx-auto w-full max-w-5xl space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span role="status" aria-live="polite" aria-atomic="true">
                    {t('settings.search.resultsCount', {
                      count: filteredTotalCount,
                    })}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() => {
                      setSearchQuery('');
                      setModifiedOnly(false);
                    }}
                  >
                    {t('settings.search.clearFilters')}
                  </Button>
                </div>
                {filteredCategories.length === 0 ? (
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
                        onClick={() => {
                          setSearchQuery('');
                          setModifiedOnly(false);
                        }}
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
                                {rowItems.map((item, index) =>
                                  renderPageRowItem(item, index),
                                )}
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
            {activeGroup && (!isFiltering || !showFilterToolbar) && (
              <div className="mx-auto w-full max-w-5xl">
                {showModelManagement && modelManagementSectionProps && (
                  <div className={activeRows.length > 0 ? 'mb-4' : undefined}>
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
                        ? 'mb-4'
                        : undefined
                    }
                  >
                    <CardHeader>
                      <CardTitle className="flex items-center gap-2">
                        <CategoryIcon category={activeGroup.id} />
                        {t('settings.models.sessionDefaults')}
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="-mb-(--card-spacing) p-0">
                      <FieldGroup className="gap-0">
                        {sessionDefaultRows.map(renderPageRowItem)}
                      </FieldGroup>
                    </CardContent>
                  </Card>
                )}
                {(splitModelSections
                  ? auxiliaryRows.length > 0 || advancedRows.length > 0
                  : activeRows.length > 0) && (
                  <Card
                    className={
                      splitModelSections && auxiliaryRows.length === 0
                        ? 'py-0'
                        : undefined
                    }
                  >
                    {(!splitModelSections || auxiliaryRows.length > 0) && (
                      <CardHeader>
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
                        <FieldGroup className="gap-0">
                          {(auxiliaryRows.length
                            ? auxiliaryRows
                            : activeRows
                          ).map(renderPageRowItem)}
                        </FieldGroup>
                      )}
                      {advancedRows.length > 0 && (
                        <Collapsible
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
                            <FieldGroup className="gap-0">
                              {advancedRows.map(renderPageRowItem)}
                            </FieldGroup>
                          </CollapsibleContent>
                        </Collapsible>
                      )}
                    </CardContent>
                  </Card>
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
