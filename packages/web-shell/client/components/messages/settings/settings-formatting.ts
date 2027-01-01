/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  languageLabel,
  languageSettingToWebShellLanguage,
} from '../../../i18n';
import {
  LANGUAGE_SETTING_KEY,
  THEME_SETTING_KEY,
  WebShellThemeId,
  themeSettingToWebShellTheme,
} from '../../../themeContext';
import { DICTATION_SETTINGS } from '../../../settings';
import { userLevelEffective } from '../../../settings-reset-effects';
import { isSettingHonoredInScope } from '../settings-search';
import { isUserOnlySetting } from '../settings-scope-policy';
import {
  formatAuxModelValue,
  formatModelFallbacksValue,
  type ModelValueLookup,
} from '../../../settings/model-setting-target';

export type ChatWidthMode = '1000' | 'wide';
export type Scope = 'user' | 'workspace';

export type Translator = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export const AUX_MODEL_SETTING_KEYS = new Set([
  'advisorModel',
  'compactionModel',
  'imageModel',
  'videoModel',
  'fastModel',
  'visionModel',
  'voiceModel',
]);
export const SESSION_DEFAULT_MODEL_KEYS = new Set([
  'serve.newSessionModel',
  'serve.subSessionModel',
  'serve.newSessionEffort',
  'serve.subSessionEffort',
]);
export const SUB_DIALOG_KEYS = new Set([
  ...AUX_MODEL_SETTING_KEYS,
  'modelFallbacks',
]);
export const HIDDEN_SETTING_KEYS = new Set([
  'ui.enableUserFeedback',
  // Compact behavior is fixed on in the web shell; the daemon schema still
  // carries the retired setting, so keep it hidden from the panel.
  'ui.compactMode',
  'mcpServers',
  // Managed through the dedicated AutofixPrSettingsCard in Daemon settings.
  'serve.autofixPr',
  'autofixPr',
  'autofixPr.defaultInstructions',
  'autofixPr.auditOnStart',
  'autofixPr.maxPushes',
  'autofixPr.autoCompressBeforeRound',
  'autofixPr.autoCompressContextRatio',
]);
export const LIVE_SETTING_KEYS = new Set([
  'experimental.liveVoice.enabled',
  'experimental.liveVoice.shortcut',
]);

export function translateSettingText(
  t: Translator,
  key: string,
  fallback: string,
): string {
  const translated = t(key);
  return translated === key ? fallback : translated;
}

export function formatSettingCategory(category: string, t: Translator): string {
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

export function formatSettingDescription(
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

export function formatSettingOption(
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

export function resolveValue(
  setting: DaemonSettingDescriptor,
  scope: Scope,
): unknown {
  if (setting.key.startsWith('permissions.autoMode.')) {
    if (setting.type === 'array') return setting.values[scope];
    return scope === 'user'
      ? (setting.values.userEffective ?? setting.values.user)
      : setting.values.effective;
  }
  if (setting.key === 'voiceModel' || DICTATION_SETTINGS.has(setting.key)) {
    return scope === 'user'
      ? userLevelEffective(setting)
      : setting.values.effective;
  }
  const scopeVal =
    scope === 'user' ? setting.values.user : setting.values.workspace;
  return scopeVal !== undefined ? scopeVal : setting.values.effective;
}

export function formatValue(
  setting: DaemonSettingDescriptor,
  scope: Scope,
  t: Translator,
  lookup?: ModelValueLookup,
): string {
  const effective = resolveValue(setting, scope);
  if (effective === undefined || effective === null) return '';
  if (
    (setting.key === 'compactionModel' || setting.key === 'fastModel') &&
    effective === ''
  )
    return t('model.useMain');
  if (setting.key === 'visionModel' && effective === '')
    return t('model.autoVision');
  if (
    (setting.key === 'advisorModel' ||
      setting.key === 'imageModel' ||
      setting.key === 'videoModel' ||
      setting.key === 'voiceModel') &&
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

export function scopeHasValue(
  setting: DaemonSettingDescriptor,
  scope: Scope,
): boolean {
  const val = scope === 'user' ? setting.values.user : setting.values.workspace;
  return val !== undefined;
}

/* Mirrors the native CLI's getScopeMessageForSetting(): "(Modified in X)"
   when only the other scope has a value, "(Also modified in X)" when both
   do. Returns the i18n key; undefined when the other scope is untouched. */
export function scopeHintKey(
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

export interface CategoryGroup {
  category: string;
  items: DaemonSettingDescriptor[];
}

export const LOCAL_SETTING_IDS = {
  appearance: 'builtin:appearance',
  careMode: 'builtin:care-mode',
  chatWidth: 'builtin:chat-width',
  chatNoiseMode: 'builtin:chat-noise-mode',
  fontSize: 'builtin:font-size',
  arrowKeyHistory: 'builtin:arrow-key-history',
  browserNotifications: 'builtin:browser-notifications',
  readAloud: 'builtin:read-aloud',
  markdownSelectionActions: 'builtin:markdown-selection-actions',
} as const;

export type LocalSettingItem = {
  type: 'local';
  localKey: keyof typeof LOCAL_SETTING_IDS;
};

export type SettingsPageItem =
  | { type: 'setting'; setting: DaemonSettingDescriptor }
  | LocalSettingItem
  | { type: 'local-control' }
  | { type: 'live' }
  | { type: 'connections' }
  | { type: 'archived-sessions' }
  | { type: 'workspace-directories' }
  | { type: 'desktop-conversations' }
  | { type: 'model-management' };

export interface SettingsPageCategory {
  id: string;
  label: string;
  items: SettingsPageItem[];
}

export interface SettingsGlobalAlert {
  key: string;
  variant: 'default' | 'destructive';
  text: string;
  dismissible: boolean;
}

export function resolveSettingsGlobalAlert({
  error,
  showInitialLoading,
  warnings,
  t,
}: {
  error?: Error;
  showInitialLoading: boolean;
  warnings?: ReadonlyArray<{ recovered?: boolean }>;
  t: Translator;
}): SettingsGlobalAlert | undefined {
  if (error) {
    return {
      key: `error:${error.message}`,
      variant: 'destructive' as const,
      text: error.message,
      dismissible: true,
    };
  }
  if (warnings?.length) {
    const text = warnings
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
}

export function resolveDisplayCategory(
  setting: DaemonSettingDescriptor,
): string {
  if (setting.key.startsWith('review.')) return 'Review';
  if (setting.key === 'privacy.usageStatisticsEnabled') return 'General';
  return setting.category;
}

export function groupByCategory(
  settings: DaemonSettingDescriptor[],
): CategoryGroup[] {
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
