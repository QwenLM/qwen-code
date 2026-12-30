/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isUserOnlySetting } from './settings-scope-policy';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import { WEB_SHELL_LANGUAGES, languageLabel } from '../../i18n';
import {
  DICTATION_SETTINGS,
  OUTPUT_LANGUAGE_SETTING_KEY,
} from '../../settings';
import {
  LANGUAGE_SETTING_KEY,
  THEME_SETTING_KEY,
  WEB_SHELL_THEMES,
} from '../../themeContext';

export type SettingsScope = 'workspace' | 'user';
export type LocalSettingKey =
  | 'chatWidth'
  | 'chatNoiseMode'
  | 'fontSize'
  | 'appearance'
  | 'careMode'
  | 'arrowKeyHistory'
  | 'browserNotifications'
  | 'readAloud'
  | 'markdownSelectionActions';
export type SectionCardKey = 'live' | 'local-control' | 'model-management';

export interface SearchableModelEntry {
  name: string;
  modelId: string;
  host: string;
  preferenceKey?: string;
}

export type ModelManagementMatchKind = 'keyword' | 'model';

export interface ModelManagementSearchMatch {
  kind: ModelManagementMatchKind;
  matchedCount: number;
}

type TranslateFn = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

const NON_RESETTABLE_SETTING_KEYS: ReadonlySet<string> = new Set([
  OUTPUT_LANGUAGE_SETTING_KEY,
  'tools.approvalMode',
  'experimental.liveVoice.enabled',
  'experimental.liveVoice.shortcut',
]);

export function isResettableSettingKey(key: string): boolean {
  return !NON_RESETTABLE_SETTING_KEYS.has(key);
}

export function isSettingWritableInScope(
  setting: DaemonSettingDescriptor,
  scope: SettingsScope,
): boolean {
  if (setting.writableScopes !== undefined) {
    return setting.writableScopes.includes(scope);
  }
  return isResettableSettingKey(setting.key);
}

export function isSettingHonoredInScope(
  setting: DaemonSettingDescriptor,
  scope: SettingsScope,
): boolean {
  if (
    scope === 'workspace' &&
    setting.writableScopes !== undefined &&
    !setting.writableScopes.includes('workspace')
  ) {
    return false;
  }
  return true;
}

export function isHttpUnsupportedStatus(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const status = (error as { status?: unknown }).status;
  return status === 404 || status === 405;
}

export function isSettingVisibleInScope(
  setting: DaemonSettingDescriptor,
  scope: SettingsScope,
  workspaceSettingsWritable: boolean,
): boolean {
  if (setting.key.startsWith('permissions.autoMode.')) {
    return (
      (scope === 'user' || workspaceSettingsWritable) &&
      setting.writableScopes?.includes(scope) === true
    );
  }
  if (DICTATION_SETTINGS.has(setting.key)) {
    return (
      (scope === 'user' || workspaceSettingsWritable) &&
      isSettingWritableInScope(setting, scope)
    );
  }
  if (
    setting.key === 'serve.newSessionModel' ||
    setting.key === 'serve.subSessionModel' ||
    setting.key === 'serve.newSessionEffort' ||
    setting.key === 'serve.subSessionEffort'
  ) {
    if (scope === 'workspace' && !workspaceSettingsWritable) return false;
    return isSettingWritableInScope(setting, scope);
  }
  if (setting.key === 'general.displayLanguage' && scope !== 'user') {
    return false;
  }
  if (
    (setting.key === LANGUAGE_SETTING_KEY ||
      setting.key === 'visionBridgeTimeoutMs') &&
    scope === 'workspace' &&
    !workspaceSettingsWritable
  ) {
    return false;
  }
  if (setting.key === OUTPUT_LANGUAGE_SETTING_KEY && scope === 'workspace') {
    return (
      workspaceSettingsWritable && isSettingWritableInScope(setting, scope)
    );
  }
  // Daemon-declared user-only settings (and the legacy fallback for older
  // daemons) must not render as editable workspace rows that answer 400.
  if (scope === 'workspace' && isUserOnlySetting(setting)) return false;
  return true;
}

export function matchesSettingQuery(
  setting: DaemonSettingDescriptor,
  normalizedQuery: string,
  t: TranslateFn,
  formatLabel: (setting: DaemonSettingDescriptor, t: TranslateFn) => string,
  formatDescription: (
    setting: DaemonSettingDescriptor,
    t: TranslateFn,
  ) => string | undefined,
  formatOption: (
    setting: DaemonSettingDescriptor,
    value: string | number,
    fallback: string,
    t: TranslateFn,
  ) => string,
): boolean {
  if (!normalizedQuery) return true;
  if (setting.key.toLowerCase().includes(normalizedQuery)) return true;
  if (setting.label.toLowerCase().includes(normalizedQuery)) return true;
  if (formatLabel(setting, t).toLowerCase().includes(normalizedQuery)) {
    return true;
  }
  if ((setting.description ?? '').toLowerCase().includes(normalizedQuery)) {
    return true;
  }
  const localizedDescription = formatDescription(setting, t);
  if (localizedDescription?.toLowerCase().includes(normalizedQuery)) {
    return true;
  }
  if (setting.options) {
    for (const option of setting.options) {
      if (String(option.value).toLowerCase().includes(normalizedQuery)) {
        return true;
      }
      if (option.label.toLowerCase().includes(normalizedQuery)) {
        return true;
      }
      if (
        formatOption(setting, option.value, option.label, t)
          .toLowerCase()
          .includes(normalizedQuery)
      ) {
        return true;
      }
    }
  }
  if (setting.key === LANGUAGE_SETTING_KEY) {
    for (const lang of WEB_SHELL_LANGUAGES) {
      if (
        lang.toLowerCase().includes(normalizedQuery) ||
        languageLabel(lang).toLowerCase().includes(normalizedQuery)
      ) {
        return true;
      }
    }
  }
  if (setting.key === THEME_SETTING_KEY) {
    for (const theme of WEB_SHELL_THEMES) {
      if (
        theme.toLowerCase().includes(normalizedQuery) ||
        t(`theme.${theme}`).toLowerCase().includes(normalizedQuery)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function matchesLocalSettingQuery(
  localKey: LocalSettingKey,
  normalizedQuery: string,
  t: TranslateFn,
  localAppearance = true,
): boolean {
  if (!normalizedQuery) return true;
  if (localKey === 'appearance') {
    return [
      'title',
      'mode',
      'system',
      'theme',
      'accent',
      'font',
      ...(localAppearance ? ['mobileBrandName', 'mobileBrandNameHint'] : []),
      'background',
      'foreground',
      'advanced',
      'reset',
    ].some((key) => {
      const label = t('appearance.' + key).toLowerCase();
      const normalizedKey = key.toLowerCase();
      const spacedKey = key
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase();
      return (
        label.includes(normalizedQuery) ||
        normalizedKey.includes(normalizedQuery) ||
        spacedKey.includes(normalizedQuery)
      );
    });
  }
  if (localKey === 'careMode') {
    const terms = [
      'ui.careMode',
      'builtin:care-mode',
      'care mode',
      '关怀模式',
      '關懷模式',
      '老年',
      '长辈',
      '适老',
      '大字',
      '高对比',
      'accessibility',
      'senior',
      'elderly',
      'high contrast',
      t('careMode.title'),
      t('careMode.description'),
      t('careMode.feature.largeText'),
      t('careMode.feature.highContrast'),
      t('careMode.feature.largeTargets'),
      t('careMode.feature.visibleActions'),
    ];
    return terms.some((term) => term.toLowerCase().includes(normalizedQuery));
  }
  if (localKey === 'chatWidth') {
    const terms = [
      'ui.chatWidth',
      t('settings.label.ui.chatWidth'),
      t('settings.description.ui.chatWidth'),
      t('settings.option.ui.chatWidth.1000'),
      t('settings.option.ui.chatWidth.wide'),
    ];
    return terms.some((term) => term.toLowerCase().includes(normalizedQuery));
  }
  if (localKey === 'chatNoiseMode') {
    const terms = [
      'ui.chatNoiseMode',
      'tool calls',
      'hide successful',
      'hide all',
      'zen',
      '降噪',
      '禅模式',
      t('settings.label.ui.chatNoiseMode'),
      t('settings.description.ui.chatNoiseMode'),
      t('settings.option.ui.chatNoiseMode.showAll'),
      t('settings.option.ui.chatNoiseMode.hideSuccessful'),
      t('settings.option.ui.chatNoiseMode.hideAll'),
      t('settings.option.ui.chatNoiseMode.zen'),
    ];
    return terms.some((term) => term.toLowerCase().includes(normalizedQuery));
  }
  if (localKey === 'fontSize') {
    const terms = [
      'ui.fontSize',
      'font size',
      'font scale',
      'text size',
      '字号',
      '字体',
      t('settings.label.ui.fontSize'),
      t('settings.description.ui.fontSize'),
      t('fontScale.option.system'),
      t('fontScale.option.standard'),
      t('fontScale.option.large'),
      t('fontScale.option.xlarge'),
      t('fontScale.option.xxlarge'),
    ];
    return terms.some((term) => term.toLowerCase().includes(normalizedQuery));
  }
  if (localKey === 'arrowKeyHistory') {
    const terms = [
      'ui.arrowKeyHistory',
      t('settings.arrowKeyHistory.label'),
      t('settings.arrowKeyHistory.description'),
    ];
    return terms.some((term) => term.toLowerCase().includes(normalizedQuery));
  }
  if (localKey === 'readAloud') {
    const terms = [
      'ui.readAloud',
      'tts',
      'speech',
      t('readAloud.settings.title'),
      t('readAloud.settings.description'),
      t('readAloud.settings.localOnly'),
      t('readAloud.settings.localOnlyHint'),
      t('readAloud.settings.voice'),
      t('readAloud.settings.voiceAuto'),
      t('readAloud.settings.rate'),
    ];
    return terms.some((term) => term.toLowerCase().includes(normalizedQuery));
  }
  if (localKey === 'markdownSelectionActions') {
    const terms = [
      'ui.markdownSelectionActions',
      'builtin:markdown-selection-actions',
      'markdown',
      'selection',
      'annotation',
      'template',
      'quick action',
      t('settings.markdownSelectionActions.title'),
      t('settings.markdownSelectionActions.description'),
    ];
    return terms.some((term) => term.toLowerCase().includes(normalizedQuery));
  }
  const terms = [
    'ui.browserNotifications',
    t('browserNotifications.label'),
    t('browserNotifications.description'),
  ];
  return terms.some((term) => term.toLowerCase().includes(normalizedQuery));
}

const MODEL_MANAGEMENT_KEYWORDS = [
  'builtin:model-management',
  'model-management',
  'models',
  'model defaults',
  'add model',
  'provider',
  'providers',
  'context window',
  'thinking',
  'reasoning',
  'endpoint',
  'tokens',
  '模型',
  '模型默认',
  '添加模型',
  '供应商',
  '提供方',
  '上下文窗口',
  '思考',
  '推理',
  '端点',
  '模型預設',
  '新增模型',
  '供應商',
  '上下文視窗',
] as const;

export function matchesModelEntryQuery(
  entry: Pick<SearchableModelEntry, 'name' | 'modelId' | 'host'>,
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true;
  return [entry.name, entry.modelId, entry.host].some((field) =>
    field.toLowerCase().includes(normalizedQuery),
  );
}

export function matchesModelManagementKeyword(
  normalizedQuery: string,
  t: TranslateFn,
): boolean {
  if (!normalizedQuery) return true;
  const terms = [
    ...MODEL_MANAGEMENT_KEYWORDS,
    t('settings.models.title'),
    t('settings.models.defaults'),
    t('settings.models.name'),
    t('settings.models.thinking'),
    t('settings.modelPreferences.contextWindow'),
    t('settings.models.add'),
    t('settings.models.providerConfiguration'),
    t('settings.models.endpoint'),
    t('settings.models.editWindow'),
    t('settings.models.filter'),
    t('settings.modelPreferences.providerDefault'),
    t('settings.modelPreferences.tokens'),
  ];
  return terms.some((term) => term.toLowerCase().includes(normalizedQuery));
}

export function matchModelManagementFilter({
  entries,
  normalizedQuery,
  modifiedOnly,
  modifiedPreferenceKeys,
  t,
}: {
  entries: readonly SearchableModelEntry[];
  normalizedQuery: string;
  modifiedOnly: boolean;
  modifiedPreferenceKeys: ReadonlySet<string>;
  t: TranslateFn;
}): ModelManagementSearchMatch | null {
  const scopedEntries = modifiedOnly
    ? entries.filter(
        (entry) =>
          entry.preferenceKey !== undefined &&
          modifiedPreferenceKeys.has(entry.preferenceKey),
      )
    : entries;

  if (modifiedOnly && scopedEntries.length === 0) {
    return null;
  }

  if (!normalizedQuery) {
    return modifiedOnly
      ? { kind: 'keyword', matchedCount: scopedEntries.length }
      : null;
  }

  if (matchesModelManagementKeyword(normalizedQuery, t)) {
    return {
      kind: 'keyword',
      matchedCount: modifiedOnly ? scopedEntries.length : 1,
    };
  }

  const matchedModels = scopedEntries.filter((entry) =>
    matchesModelEntryQuery(entry, normalizedQuery),
  );
  if (matchedModels.length > 0) {
    return { kind: 'model', matchedCount: matchedModels.length };
  }

  return null;
}

export function countFilteredCategoryItems(
  groups: ReadonlyArray<{ items: ReadonlyArray<{ type: string }> }>,
  modelManagementMatch: ModelManagementSearchMatch | null,
): number {
  return groups.reduce(
    (sum, group) =>
      sum +
      group.items.reduce(
        (groupSum, item) =>
          groupSum +
          (item.type === 'model-management'
            ? (modelManagementMatch?.matchedCount ?? 1)
            : 1),
        0,
      ),
    0,
  );
}

export function matchesSectionCardQuery(
  cardKey: SectionCardKey,
  normalizedQuery: string,
  t: TranslateFn,
): boolean {
  if (!normalizedQuery) return true;
  if (cardKey === 'model-management') {
    return matchesModelManagementKeyword(normalizedQuery, t);
  }
  if (cardKey === 'live') {
    const terms = [
      'experimental.liveVoice',
      'live',
      t('settings.liveSetup.title'),
      t('settings.liveSetup.description'),
      t('settings.liveSetup.browserDescription'),
      t('settings.scope.daemon'),
    ];
    return terms.some((term) => term.toLowerCase().includes(normalizedQuery));
  }
  const terms = [
    'localControl',
    t('settings.localControl.title'),
    t('settings.localControl.description'),
    t('settings.scope.daemon'),
  ];
  return terms.some((term) => term.toLowerCase().includes(normalizedQuery));
}

export function matchesCodexDiagnosticsQuery(
  normalizedQuery: string,
  t: TranslateFn,
): boolean {
  if (!normalizedQuery) return false;
  const terms = [
    'codex',
    'codex cli',
    'codexdiagnostics',
    'test connection',
    t('codexDiagnostics.title'),
    t('codexDiagnostics.description'),
    t('codexDiagnostics.test'),
  ];
  return terms.some((term) => term.toLowerCase().includes(normalizedQuery));
}

export function formatDefaultSettingValue(
  setting: DaemonSettingDescriptor,
  t: TranslateFn,
  formatOption: (
    setting: DaemonSettingDescriptor,
    value: string | number,
    fallback: string,
    t: TranslateFn,
  ) => string,
): string | undefined {
  const def = setting.default;
  if (def === undefined || def === null || def === '') return undefined;
  if (setting.type === 'boolean') {
    return def === true ? t('settings.value.on') : t('settings.value.off');
  }
  if (setting.type === 'enum' && setting.options) {
    const match = setting.options.find((opt) => opt.value === def);
    if (match) {
      return formatOption(setting, match.value, match.label, t);
    }
  }
  if (Array.isArray(def)) {
    return def.length > 0 ? def.join(', ') : undefined;
  }
  if (typeof def === 'object') return undefined;
  const text = String(def);
  return text.length > 32 ? `${text.slice(0, 29)}…` : text;
}

export function collectPendingRestartLabels(
  restartPendingKeys: ReadonlySet<string>,
  settings: readonly DaemonSettingDescriptor[],
  t: TranslateFn,
  formatLabel: (setting: DaemonSettingDescriptor, t: TranslateFn) => string,
): string[] {
  const seenKeys = new Set<string>();
  const labels: string[] = [];
  for (const entry of restartPendingKeys) {
    const separator = entry.indexOf(':');
    const key = separator >= 0 ? entry.slice(separator + 1) : entry;
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const descriptor = settings.find((setting) => setting.key === key);
    labels.push(descriptor ? formatLabel(descriptor, t) : key);
  }
  return labels;
}
