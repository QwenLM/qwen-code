/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext, type MutableRefObject } from 'react';
import { ActivityIcon, CableIcon, RotateCcwIcon } from 'lucide-react';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  WEB_SHELL_LANGUAGES,
  languageLabel,
  languageSettingToWebShellLanguage,
  useI18n,
  type WebShellLanguage,
} from '../../../i18n';
import { ArrowKeyHistoryContext } from '../../../WebShellContexts';
import { useBrowserNotificationSettings } from '../../../browser-turn-notifications';
import { ReadAloudSettingsRow } from '../../../read-aloud/ReadAloudSettingsRow';
import { MarkdownSelectionActionsSettingsRow } from '../../artifacts/MarkdownSelectionActionsSettingsRow';
import { LiveVoiceSettingsCard } from '../../../live/LiveVoiceSettingsCard';
import { AppearanceSettings } from '../../../themes/AppearanceSettings';
import type { UseLiveVoiceSetupResult } from '../../../live/useLiveVoiceSetup';
import {
  WEB_SHELL_THEMES,
  THEME_SETTING_KEY,
  LANGUAGE_SETTING_KEY,
  themeSettingToWebShellTheme,
  useTheme,
  webShellThemeToSettingValue,
  type WebShellTheme,
} from '../../../themeContext';
import { LocalControlSettingsCard } from '../LocalControlSettingsCard';
import { isTightenOnlySetting } from '../settings-scope-policy';
import { OutputLanguageCombobox } from '../OutputLanguageCombobox';
import { ApprovalModeCheckboxes } from '../ApprovalModeCheckboxes';
import { Badge } from '../../ui/badge';
import { Button } from '../../ui/button';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../ui/select';
import { Separator } from '../../ui/separator';
import { Spinner } from '../../ui/spinner';
import { Switch } from '../../ui/switch';
import { CareModeSettingsRow } from '../../../care-mode';
import {
  OUTPUT_LANGUAGE_SETTING_KEY,
  PR_WATCH_ACTIONS_SETTING_KEY,
  SESSION_RECAP_SETTING_KEY,
} from '../../../settings';
import { PrActionTemplatesEditor } from '../../settings/PrActionTemplatesEditor';
import { FontSizeSettingsControl } from '../../../typography/FontSizeSettingsControl';
import { ChatNoiseModeSettingsRow } from '../../../chat-noise-mode/ChatNoiseModeSettingsRow';
import {
  formatDefaultSettingValue,
  isSettingHonoredInScope,
  isSettingVisibleInScope,
  isSettingWritableInScope,
} from '../settings-search';
import { isUserOnlySetting } from '../settings-scope-policy';
import { SettingsRow } from './SettingsRow';
import {
  AUTO_COMPACT_THRESHOLD_KEY,
  PercentThresholdInput,
  SettingInput,
  formatThresholdPercent,
} from './SettingInput';
import {
  formatSubDialogTooltip,
  type ModelValueLookup,
} from '../../../settings/model-setting-target';
import {
  formatSettingDescription,
  formatSettingLabel,
  formatSettingOption,
  formatValue,
  resolveValue,
  scopeHasValue,
  scopeHintKey,
  SUB_DIALOG_KEYS,
  type ChatWidthMode,
  type Scope,
  type SettingsPageItem,
} from './settings-formatting';

export type SettingsFieldErrors = Readonly<
  Record<string, { message: string; local?: boolean }>
>;

export interface SettingsPageRowItemProps {
  item: SettingsPageItem;
  index: number;
  scope: Scope;
  settingsId: string;
  workspaceSettingsWritable: boolean;
  liveSetup?: UseLiveVoiceSetupResult;
  hasConnectionsCategory: boolean;
  onOpenDaemonStatus?: () => void;
  onSelectCategory: (categoryId: string) => void;
  onGuardNavigation?: (action: () => void) => void;
  modelValueLookup?: ModelValueLookup;
  categoryButtonRefs: MutableRefObject<Map<string, HTMLButtonElement>>;
  chatWidthMode: ChatWidthMode;
  onChatWidthModeChange: (mode: ChatWidthMode) => void;
  fieldErrors: SettingsFieldErrors;
  busyKeys: ReadonlySet<string>;
  onSetValue: (
    key: string,
    value: unknown,
    onSaved?: () => void,
  ) => Promise<boolean>;
  onUnsetValue: (key: string) => void;
  setFieldError: (key: string, nextError: string, local?: boolean) => void;
  clearFieldError: (key: string) => void;
  clearLocalFieldError: (scopedKey: string) => void;
  canUnset: boolean;
  unsetUnsupported: boolean;
  onLanguageChange: (language: WebShellLanguage, scope: Scope) => void;
  onOutputLanguageChange: (language: string) => Promise<boolean> | boolean;
  onSubDialog: (settingKey: string, scope: Scope) => void;
  onThemeChange: (theme: WebShellTheme) => void;
  hasAppearance: boolean;
  localAppearance: boolean;
  workspaceRecapWritable?: boolean;
  voiceModel?: DaemonSettingDescriptor;
}

export function settingsPageItemKey(
  item: SettingsPageItem,
  scope: Scope,
): string {
  if (item.type === 'local') return item.localKey;
  if (item.type === 'setting') return `${scope}:${item.setting.key}`;
  if (item.type === 'live') return 'live-voice-setup';
  return item.type;
}

function SettingSelect({
  value,
  onChange,
  options,
  ariaLabel,
  disabled = false,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  options: Array<{ value: string; label: string }>;
  ariaLabel: string;
  disabled?: boolean;
  placeholder?: string;
}) {
  return (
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
}

function SettingControl({
  setting,
  unsetBadgeId,
  scope,
  disabled,
  invalid,
  onSetValue,
  onReset,
  onSubDialog,
  onLanguageChange,
  onOutputLanguageChange,
  onThemeChange,
  hasAppearance,
  localAppearance,
  modelValueLookup,
  setFieldError,
  clearFieldError,
  clearLocalFieldError,
}: {
  setting: DaemonSettingDescriptor;
  unsetBadgeId: string | undefined;
  onReset?: () => void;
  scope: Scope;
  disabled: boolean;
  invalid: boolean;
  onSetValue: (
    key: string,
    value: unknown,
    onSaved?: () => void,
  ) => Promise<boolean>;
  onSubDialog: (settingKey: string, scope: Scope) => void;
  onLanguageChange: (language: WebShellLanguage, scope: Scope) => void;
  onOutputLanguageChange: (language: string) => Promise<boolean> | boolean;
  onThemeChange: (theme: WebShellTheme) => void;
  hasAppearance: boolean;
  localAppearance: boolean;
  modelValueLookup?: ModelValueLookup;
  setFieldError: (key: string, nextError: string, local?: boolean) => void;
  clearFieldError: (key: string) => void;
  clearLocalFieldError: (scopedKey: string) => void;
}) {
  const { language: selectedLanguage, t } = useI18n();
  const selectedTheme = useTheme();
  const value = resolveValue(setting, scope);

  // Theme is a daemon-backed setting, so update both the live shell and the
  // settings API. Language is applied through the language callback (which
  // forwards the selected scope to the /language command). Both controls
  // reflect the value for the SELECTED scope, falling back to the live value.
  if (setting.key === THEME_SETTING_KEY) {
    return (
      <SettingSelect
        value={themeSettingToWebShellTheme(value) ?? selectedTheme}
        onChange={(next) => {
          const theme = next as WebShellTheme;
          onSetValue(
            THEME_SETTING_KEY,
            webShellThemeToSettingValue(theme),
            !localAppearance && scope === 'user'
              ? () => onThemeChange(theme)
              : undefined,
          );
        }}
        options={WEB_SHELL_THEMES.map((theme) => ({
          value: theme,
          label: hasAppearance ? t('appearance.' + theme) : t(`theme.${theme}`),
        }))}
        ariaLabel={formatSettingLabel(setting, t, hasAppearance)}
        disabled={disabled}
      />
    );
  }

  if (setting.key === LANGUAGE_SETTING_KEY) {
    return (
      <SettingSelect
        value={languageSettingToWebShellLanguage(value) ?? selectedLanguage}
        onChange={(next) => onLanguageChange(next as WebShellLanguage, scope)}
        options={WEB_SHELL_LANGUAGES.map((language) => ({
          value: language,
          label: languageLabel(language),
        }))}
        ariaLabel={formatSettingLabel(setting, t)}
        disabled={disabled}
      />
    );
  }

  if (setting.key === OUTPUT_LANGUAGE_SETTING_KEY) {
    // Only user preferences go through the session's language command.
    const scopedValue =
      scope === 'user'
        ? (setting.values.user ?? setting.values.userEffective ?? value)
        : value;
    const effective = String(scopedValue ?? '').trim();
    return (
      <OutputLanguageCombobox
        name={setting.key}
        label={formatSettingLabel(setting, t)}
        value={effective.toLowerCase() === 'auto' ? '' : effective}
        options={setting.options ?? []}
        placeholder={t('settings.placeholder.general.outputLanguage')}
        disabled={disabled}
        onCommit={(next) => {
          const language = String(next ?? '').trim();
          return scope === 'workspace'
            ? onSetValue(setting.key, language || 'auto')
            : onOutputLanguageChange(language);
        }}
      />
    );
  }

  if (setting.key === 'ui.allowedApprovalModes') {
    return (
      <ApprovalModeCheckboxes
        label={formatSettingLabel(setting, t)}
        value={value}
        disabled={disabled || !isSettingWritableInScope(setting, scope)}
        onChange={(next) => onSetValue(setting.key, next)}
      />
    );
  }

  if (SUB_DIALOG_KEYS.has(setting.key)) {
    const displayValue = formatValue(setting, scope, t, modelValueLookup);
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
        className="max-w-[min(260px,100%)] min-w-0 @2xl/field-group:w-[260px]"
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
          onSetValue(setting.key, unsetToggleValue ?? next)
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
    return (
      <SettingSelect
        value={String(value)}
        onChange={(next) => onSetValue(setting.key, Number(next))}
        options={['1', '2', '3'].map((count) => ({
          value: count,
          label: count,
        }))}
        ariaLabel={formatSettingLabel(setting, t)}
        disabled={disabled}
      />
    );
  }

  if (setting.type === 'enum' && setting.options?.length) {
    const currentIndex = setting.options.findIndex(
      (option) => option.value === value,
    );
    return (
      <SettingSelect
        value={currentIndex >= 0 ? String(currentIndex) : ''}
        onChange={(next) => {
          const option = setting.options?.[Number(next)];
          if (option) onSetValue(setting.key, option.value);
        }}
        options={setting.options.map((option, index) => ({
          value: String(index),
          label: formatSettingOption(setting, option.value, option.label, t),
        }))}
        ariaLabel={formatSettingLabel(setting, t)}
        disabled={disabled}
        placeholder={
          setting.key === 'model.reasoningEffort'
            ? value === 'none'
              ? t('reasoning.effort.none')
              : String(value ?? t('settings.value.unset'))
            : undefined
        }
      />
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
        onCommit={(next) => onSetValue(setting.key, next)}
        invalid={invalid}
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
        setting.key.startsWith('permissions.autoMode.hints.')
          ? 'hints'
          : setting.type === 'integer'
            ? 'integer'
            : setting.type === 'number'
              ? 'number'
              : 'text'
      }
      value={value}
      placeholder={
        setting.key === 'general.voice.language'
          ? t('settings.dictation.auto')
          : undefined
      }
      minimum={setting.minimum}
      maximum={setting.maximum}
      disabled={disabled}
      invalid={invalid}
      className={
        setting.type === 'number' || setting.type === 'integer'
          ? undefined
          : 'w-[min(220px,50vw)] max-md:w-full'
      }
      onCommit={(next) =>
        next === undefined ? onReset?.() : onSetValue(setting.key, next)
      }
      onValidationError={(err) => setFieldError(setting.key, err, true)}
      onClearError={() => clearFieldError(setting.key)}
      onClearValidationError={() => clearLocalFieldError(scopedKey)}
    />
  );
}

export function SettingsPageRowItem({
  item,
  index,
  scope,
  settingsId,
  workspaceSettingsWritable,
  liveSetup,
  hasConnectionsCategory,
  onOpenDaemonStatus,
  onSelectCategory,
  onGuardNavigation,
  modelValueLookup,
  categoryButtonRefs,
  chatWidthMode,
  onChatWidthModeChange,
  fieldErrors,
  busyKeys,
  onSetValue,
  onUnsetValue,
  setFieldError,
  clearFieldError,
  clearLocalFieldError,
  canUnset,
  unsetUnsupported,
  onLanguageChange,
  onOutputLanguageChange,
  onSubDialog,
  onThemeChange,
  hasAppearance,
  localAppearance,
  workspaceRecapWritable,
  voiceModel,
}: SettingsPageRowItemProps) {
  const { t } = useI18n();
  const arrowKeyHistory = useContext(ArrowKeyHistoryContext);
  const notifications = useBrowserNotificationSettings();
  const separator = index > 0 && (
    <Separator className="mx-5 w-auto max-md:mx-4" />
  );
  const focusHighlightClass =
    'transition-colors data-[settings-focused=true]:rounded-lg data-[settings-focused=true]:bg-accent/40 data-[settings-focused=true]:ring-2 data-[settings-focused=true]:ring-primary/40';
  if (item.type === 'local' && item.localKey === 'appearance') {
    return (
      <div
        key={item.localKey}
        data-settings-focus-id={`local:${item.localKey}`}
        className={focusHighlightClass}
      >
        {separator}
        <AppearanceSettings />
      </div>
    );
  }
  if (item.type === 'local' && item.localKey === 'careMode') {
    return (
      <div
        key={item.localKey}
        data-settings-focus-id={`local:${item.localKey}`}
        className={focusHighlightClass}
      >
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
      <div
        key={item.localKey}
        data-settings-focus-id={`local:${item.localKey}`}
        className={focusHighlightClass}
      >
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
      <div
        key={item.localKey}
        data-settings-focus-id={`local:${item.localKey}`}
        className={focusHighlightClass}
      >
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
      <div
        key={item.localKey}
        data-settings-focus-id={`local:${item.localKey}`}
        className={focusHighlightClass}
      >
        {separator}
        <FontSizeSettingsControl />
      </div>
    );
  }
  if (item.type === 'local' && item.localKey === 'chatNoiseMode') {
    return (
      <div
        key={item.localKey}
        data-settings-focus-id={`local:${item.localKey}`}
        className={focusHighlightClass}
      >
        {separator}
        <ChatNoiseModeSettingsRow />
      </div>
    );
  }
  if (item.type === 'local' && item.localKey === 'readAloud') {
    return (
      <div
        key={item.localKey}
        data-settings-focus-id={`local:${item.localKey}`}
        className={focusHighlightClass}
      >
        {separator}
        <ReadAloudSettingsRow />
      </div>
    );
  }
  if (item.type === 'local' && item.localKey === 'markdownSelectionActions') {
    return (
      <div
        key={item.localKey}
        data-settings-focus-id={`local:${item.localKey}`}
        className={focusHighlightClass}
      >
        {separator}
        <MarkdownSelectionActionsSettingsRow />
      </div>
    );
  }
  if (item.type === 'local') {
    return (
      <div
        key={item.localKey}
        data-settings-focus-id={`local:${item.localKey}`}
        className={focusHighlightClass}
      >
        {separator}
        <SettingsRow
          title={t('settings.label.ui.chatWidth')}
          description={t('settings.description.ui.chatWidth')}
          metadata={
            <Badge variant="outline">{t('settings.scope.browser')}</Badge>
          }
          control={
            <SettingSelect
              value={chatWidthMode}
              onChange={(next) => onChatWidthModeChange(next as ChatWidthMode)}
              options={[
                {
                  value: '1000',
                  label: t('settings.option.ui.chatWidth.1000'),
                },
                {
                  value: 'wide',
                  label: t('settings.option.ui.chatWidth.wide'),
                },
              ]}
              ariaLabel={t('settings.label.ui.chatWidth')}
            />
          }
        />
      </div>
    );
  }
  if (item.type === 'live') {
    return liveSetup ? (
      <div
        key="live-voice-setup"
        data-settings-focus-id="card:live"
        className={focusHighlightClass}
      >
        {separator}
        <LiveVoiceSettingsCard setup={liveSetup} />
      </div>
    ) : null;
  }
  if (item.type === 'local-control') {
    return (
      <div
        key="local-control"
        data-settings-focus-id="card:local-control"
        className={focusHighlightClass}
      >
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
                  const openConnections = () => {
                    onSelectCategory('Connections');
                    // The pressed button unmounts with the swapped item
                    // group; move focus to the destination nav pill so
                    // keyboard users do not drop to body.
                    categoryButtonRefs.current.get('Connections')?.focus();
                  };
                  if (onGuardNavigation) onGuardNavigation(openConnections);
                  else openConnections();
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
                onClick={() => {
                  if (onGuardNavigation) onGuardNavigation(onOpenDaemonStatus);
                  else onOpenDaemonStatus();
                }}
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
  const needsVoiceModel =
    setting.key === 'general.voice.enabled' &&
    (!voiceModel || !String(resolveValue(voiceModel, scope) ?? '').trim());
  const tightenHint =
    scope === 'workspace' && isTightenOnlySetting(setting)
      ? t('settings.tightenOnlyHint')
      : undefined;
  const hintKey = scopeHintKey(setting, scope);
  const hasScopeValue =
    isSettingHonoredInScope(setting, scope) && scopeHasValue(setting, scope);
  const otherScope: Scope = scope === 'workspace' ? 'user' : 'workspace';
  const otherScopeHasValue =
    !isUserOnlySetting(setting) &&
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
    canUnset &&
    !unsetUnsupported &&
    hasScopeValue &&
    isSettingWritableInScope(setting, scope);
  const isBusy = busyKeys.has(`${scope}:${setting.key}`);
  // User-scope settings are editable (this PR enables user-scope writes); the
  // daemon rejects disallowed keys regardless of scope.
  const disabled =
    isBusy ||
    (needsVoiceModel && resolveValue(setting, scope) !== true) ||
    (scope === 'workspace' &&
      setting.key === SESSION_RECAP_SETTING_KEY &&
      workspaceRecapWritable === false);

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

  if (setting.key === PR_WATCH_ACTIONS_SETTING_KEY) {
    const rowError = fieldErrors[`${scope}:${setting.key}`]?.message;
    return (
      <div key={`${scope}:${setting.key}`}>
        {separator}
        <div className="space-y-2.5 px-5 py-3 max-md:px-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{label}</span>
                {primaryBadge}
                {restartHintBadge}
              </div>
              {description && (
                <p className="text-xs text-muted-foreground">{description}</p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {isBusy && <Spinner />}
              {canReset && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isBusy}
                  data-reset-setting={setting.key}
                  aria-label={t('settings.reset.ariaLabel', { label })}
                  className="gap-1 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => onUnsetValue(setting.key)}
                >
                  <RotateCcwIcon className="size-3.5" aria-hidden="true" />
                  {t('settings.action.reset')}
                </Button>
              )}
            </div>
          </div>
          {rowError && (
            <p role="alert" className="text-xs text-destructive">
              {rowError}
            </p>
          )}
          <PrActionTemplatesEditor
            value={resolveValue(setting, scope)}
            disabled={disabled || !isSettingWritableInScope(setting, scope)}
            onCommit={(next) => onSetValue(setting.key, next)}
            onUnset={canUnset ? () => onUnsetValue(setting.key) : undefined}
            modeSwitchConfirmationRequired={!scopeHasValue(setting, scope)}
          />
        </div>
      </div>
    );
  }

  return (
    // Scope-keyed so a scope switch remounts the row: a rollback restores the
    // snapshot of the scope that started the write, and reusing the input
    // across scopes would copy that value into the other scope's field.
    // Saving alone must not remount it — that would drop the draft.
    <div
      key={`${scope}:${setting.key}`}
      data-settings-focus-id={`setting:${setting.key}`}
      className={focusHighlightClass}
    >
      {separator}
      <SettingsRow
        title={label}
        description={
          [
            needsVoiceModel && t('settings.dictation.chooseModel'),
            description,
            tightenHint,
            scopeHint,
            defaultHint,
          ]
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
          <div className="flex max-w-full flex-wrap items-center justify-start gap-2 @xl/field-group:justify-end">
            {isBusy && <Spinner />}
            <SettingControl
              setting={setting}
              unsetBadgeId={unsetBadgeId}
              onReset={canReset ? () => onUnsetValue(setting.key) : undefined}
              scope={scope}
              disabled={disabled}
              invalid={Boolean(fieldErrors[`${scope}:${setting.key}`])}
              onSetValue={onSetValue}
              onSubDialog={onSubDialog}
              onLanguageChange={onLanguageChange}
              onOutputLanguageChange={onOutputLanguageChange}
              onThemeChange={onThemeChange}
              hasAppearance={hasAppearance}
              localAppearance={localAppearance}
              modelValueLookup={modelValueLookup}
              setFieldError={setFieldError}
              clearFieldError={clearFieldError}
              clearLocalFieldError={clearLocalFieldError}
            />
            {canReset && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={isBusy}
                data-reset-setting={setting.key}
                aria-label={t('settings.reset.ariaLabel', { label })}
                className="gap-1 text-xs text-muted-foreground hover:text-foreground"
                onClick={() => onUnsetValue(setting.key)}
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
}
